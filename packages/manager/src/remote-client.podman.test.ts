import { execFile, spawn, type ChildProcess } from "node:child_process";
import { X509Certificate } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { addressesOf } from "./addresses.js";
import { containerName } from "./apps/paths.js";
import { hashPassword } from "./auth/password.js";
import { BrowserPool } from "./browser/pool.js";
import { createAdmin } from "./http/admin.js";
import { ensureImage } from "./templates/registry.js";
import { testAuthority } from "./testing/certificate.test-helper.js";
import { freePort, makeDeps, startManager, startTestCaddy, waitFor, type TestDeps } from "./testing/stack.test-helper.js";
import { serverTrust } from "./tls/authority.js";

/**
 * An agent in a container of its own, which reaches this machine only the way
 * another computer would: by name, over the network, and not its loopback.
 */

const HOST = "box.test";
const PASSWORD = "a-long-enough-password";
const LONG = 300_000;
const REPO = fileURLToPath(new URL("../../..", import.meta.url)).replace(/\/$/, "");
const SCRIPT = fileURLToPath(new URL("./testing/remote-client.mjs", import.meta.url));
const run = promisify(execFile);

const root = mkdtempSync(join(tmpdir(), "tc-remote-"));
const office = testAuthority(join(root, "office"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const leaf = (name: string) => {
  const { cert, key } = office.issue(HOST, `*.${HOST}`);
  const files = { cert: join(root, `${name}.crt`), key: join(root, `${name}.key`) };
  writeFileSync(files.cert, cert);
  writeFileSync(files.key, key);
  return files;
};

describe.each(["internal", "files", "proxy"] as const)("an agent on another computer, tls = %s", (tls) => {
  const app = `rc-${tls}-${process.pid}`;
  const dir = join(root, tls);
  let deps: TestDeps;
  let server: Server;
  let caddy: { stop: () => void };
  let front: ChildProcess | undefined;
  let image: string;

  /** Run the client. `ca` is all it trusts beyond the public authorities. */
  async function client(ca: string | null, ...args: string[]): Promise<Record<string, unknown>> {
    const shared = join(dir, "client");
    mkdirSync(shared, { recursive: true });
    if (ca) writeFileSync(join(shared, "ca.crt"), ca);
    const names = [HOST, `${app}.${HOST}`].flatMap((n) => ["--add-host", `${n}:host-gateway`]);
    // The "provided" modes stand for a computer that trusts the office's authority already, git included.
    const system = tls === "internal" ? [] : ["-e", "GIT_SSL_CAINFO=/shared/ca.crt"];
    const trust = ca ? ["-e", "NODE_EXTRA_CA_CERTS=/shared/ca.crt", ...system] : [];
    const { stdout } = await run(
      "podman",
      ["run", "--rm", "--pull=never", "--name", `tc-client-${app}`, "--security-opt", "label=disable", ...names, "-v", `${shared}:/shared:ro`, "-v", `${REPO}:${REPO}:ro`, ...trust, "-e", "HOME=/tmp/home", "--entrypoint", "sh", image, "-c", `mkdir -p /tmp/home && exec node "$0" "$@"`, SCRIPT, ...args],
      { maxBuffer: 10_000_000, timeout: 240_000 },
    );
    return JSON.parse(stdout.trim().split("\n").at(-1)!) as Record<string, unknown>;
  }

  beforeAll(async () => {
    mkdirSync(dir, { recursive: true });
    const caddyPort = await freePort();
    const httpsPort = await freePort();
    const files = leaf(tls);
    deps = makeDeps({
      TC_DATA_DIR: join(dir, "data"),
      TC_NETWORK_HOST: HOST,
      TC_TLS: tls,
      ...(tls === "files" ? { TC_TLS_CERT: files.cert, TC_TLS_KEY: files.key } : {}),
      ...(tls === "proxy" ? { TC_TRUSTED_PROXIES: "127.0.0.1" } : {}),
      TC_CADDY_PORT: String(caddyPort),
      TC_HTTPS_PORT: String(httpsPort),
      TC_LISTEN: `127.0.0.1:${await freePort()}`,
      TC_CADDY_ADMIN: `http://127.0.0.1:${await freePort()}`,
    });
    const template = deps.templates.get("static");
    await ensureImage(deps.runtime, template);
    image = template.image;
    createAdmin(deps.db, "owner", await hashPassword(PASSWORD));
    caddy = await startTestCaddy(deps.config, dir);
    ({ server } = await startManager(deps));
    if (tls === "proxy") {
      const config = join(dir, "Caddyfile.front");
      writeFileSync(
        config,
        `{\n\tadmin off\n\tauto_https off\n\tpersist_config off\n}\nhttps://${HOST}:${httpsPort}, https://*.${HOST}:${httpsPort} {\n\ttls ${files.cert} ${files.key}\n\treverse_proxy 127.0.0.1:${caddyPort}\n}\n`,
      );
      front = spawn("caddy", ["run", "--config", config, "--adapter", "caddyfile"], { stdio: "ignore" });
      // The browser uses the owner's DNS and certificate store here, which this test has to stand in for.
      await deps.browser.close();
      deps.browser = new BrowserPool({
        idleMs: 5_000,
        args: () => Promise.resolve([`--host-resolver-rules=MAP *.${HOST} 127.0.0.1`, "--ignore-certificate-errors"]),
      });
    }
    await waitFor("the certificate", () => tls !== "internal" || (serverTrust(deps.config) as { ca_pem?: string | null }).ca_pem !== null);
  }, LONG);

  afterAll(async () => {
    front?.kill();
    server?.closeAllConnections();
    server?.close();
    await deps?.browser.close();
    await deps?.runtime.remove(containerName(app));
    await deps?.runtime.close();
    caddy?.stop();
    await run("podman", ["rm", "-f", "--ignore", `tc-client-${app}`]);
  }, 60_000);

  it("gets nowhere without the certificate", async () => {
    const results = await client(null, "--untrusted", addressesOf(deps.config).mcp, app);
    expect(Object.keys(results)).toEqual(["info", "mcp", "git", "register"]);
    for (const [step, result] of Object.entries(results)) expect(result, step).toMatch(/certificate|UNABLE_TO_|SELF_SIGNED/i);
  }, LONG);

  it("signs in, creates, pushes twice, looks and publishes with it", async () => {
    const trust = serverTrust(deps.config);
    expect(trust.tls).toBe(tls === "internal" ? "private" : "provided");
    const ca = trust.tls === "private" ? trust.ca_pem! : office.pem;
    const r = await client(ca, addressesOf(deps.config).mcp, app, PASSWORD);
    expect(r).toMatchObject({ live: true, liveUrl: deps.apps.urls(app).live, screenshot: { ok: true } });
    expect((r.screenshot as { bytes: number }).bytes).toBeGreaterThan(1000);
    // The browser that signs in is on the agent's computer, so that is where "localhost" leads.
    expect(r.redirectUrl).toMatch(/^http:\/\/localhost:\d+\/callback$/);
    const notes = (r.notes as string[]).join("\n");
    expect(notes).not.toMatch(/sslVerify/i);
    if (trust.tls === "private") {
      expect(r).toMatchObject({ caPem: trust.ca_pem, caFile: `~/.app-toolchest/${HOST}.crt` });
      expect(new X509Certificate(trust.ca_pem!).fingerprint256).toBe(trust.ca_sha256);
      expect(trust.ca_pem).not.toContain("PRIVATE KEY");
      expect(notes).toContain("First save ca_pem");
    } else {
      expect(r).toMatchObject({ caPem: null, caFile: null });
    }
  }, LONG);
});
