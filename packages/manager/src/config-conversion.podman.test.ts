import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import { request } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, beforeAll, expect, it } from "vitest";
import { AppLocks } from "./apps/locks.js";
import { containerName, movedContainerName } from "./apps/paths.js";
import { moveToPublicPort, reconcile } from "./apps/reconcile.js";
import { AppService } from "./apps/service.js";
import { loadConfig } from "./config.js";
import { freePort, makeDeps, startManager, startTestCaddy, waitFor, type TestDeps } from "./testing/stack.test-helper.js";
import { readAuthority } from "./tls/authority.js";

/**
 * An install with `lanHost`, as scripts/install.sh finds it: its app keeps its
 * history and data. The containers of such an install are the same as on
 * localhost, so that is how this one starts.
 */

const HOST = "box.test";
const NAME = `conv${process.pid}`;
const MANAGER = fileURLToPath(new URL("..", import.meta.url));

let root: string;
let configFile: string;
let old: TestDeps;
let caddy: { stop: () => void } | undefined;
let server: Server | undefined;

/** Run scripts/install-helper.ts as the installer does. */
async function helper(...args: string[]): Promise<string> {
  const { stdout } = await promisify(execFile)(join(MANAGER, "node_modules/.bin/tsx"), ["--conditions=source", "scripts/install-helper.ts", ...args], {
    cwd: MANAGER,
    env: { ...process.env, TC_CONFIG: configFile },
  });
  return stdout;
}

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "tc-convert-"));
  const dataDir = join(root, "data");
  mkdirSync(dataDir);
  const settings = { listen: `127.0.0.1:${await freePort()}`, caddyAdmin: `http://127.0.0.1:${await freePort()}`, caddyPort: await freePort() };
  configFile = join(root, "config.toml");
  writeFileSync(
    configFile,
    `# Mine\ndataDir = "${dataDir}"\nlisten = "${settings.listen}"\ncaddyAdmin = "${settings.caddyAdmin}"\ncaddyPort = ${settings.caddyPort}\nhttpsPort = ${await freePort()}\npublicUrl = "http://localhost:${settings.caddyPort}"\nlanHost = "${HOST}" # in the router\n`,
  );
  old = makeDeps({ TC_DATA_DIR: dataDir, TC_LISTEN: settings.listen, TC_CADDY_ADMIN: settings.caddyAdmin, TC_CADDY_PORT: String(settings.caddyPort) });
  caddy = await startTestCaddy(old.config, root);
  await (await old.apps.create(NAME, "test", "node-sqlite")).ready;
}, 300_000);

afterAll(async () => {
  server?.close();
  caddy?.stop();
  for (const c of [containerName(NAME), movedContainerName(NAME)]) await old.runtime.remove(c);
  await old.runtime.close();
  rmSync(root, { recursive: true, force: true });
}, 60_000);

it("converts an install with lanHost, and its app keeps its history and data", async () => {
  const clicks = `http://127.0.0.1:${old.apps.get(NAME)!.ports.preview}/api/clicks`;
  for (let i = 0; i < 3; i++) expect((await fetch(clicks, { method: "POST" })).status).toBe(200);
  const history = await old.repos.log(NAME);

  const before = readFileSync(configFile, "utf8");
  expect(() => loadConfig({ env: {}, configFile })).toThrow(/publicUrl|lanHost/);
  expect(await helper("conversion")).toContain(`lanHost becomes networkHost = "${HOST}", and publicUrl goes`);
  await helper("check");
  // Asking changed nothing, and uninstalling would still find the data.
  expect(readFileSync(configFile, "utf8")).toBe(before);
  expect(await helper("data-dir")).toBe(old.config.dataDir);

  await helper("write-config");
  expect(readFileSync(configFile, "utf8")).toBe(before.replace(/publicUrl.*\n/, "").replace("lanHost", "networkHost"));
  expect(readFileSync(`${configFile}.before-network-mode`, "utf8")).toBe(before);
  // Running the installer again finds nothing to do.
  expect(await helper("conversion")).toBe("");
  await helper("write-config");
  expect(readdirSync(root).filter((f) => f.startsWith("config.toml."))).toHaveLength(1);

  const config = { ...loadConfig({ env: {}, configFile }), portRange: old.config.portRange };
  caddy!.stop();
  const parts = makeDeps({ TC_DATA_DIR: config.dataDir, TC_NETWORK_HOST: HOST, TC_LISTEN: config.listen, TC_CADDY_ADMIN: config.caddyAdmin, TC_CADDY_PORT: String(config.caddyPort), TC_HTTPS_PORT: String(config.httpsPort) });
  expect(config).toEqual(parts.config);
  const net = { ...old, config, caddy: parts.caddy, oauth: parts.oauth };
  net.apps = new AppService(net);
  caddy = await startTestCaddy(config, root);
  ({ server } = await startManager(net));
  expect((await reconcile(net.apps, net.runtime, net.caddy, undefined, () => {})).failed).toEqual([]);
  await moveToPublicPort(net.apps, new AppLocks(), () => {});
  await waitFor("the certificate", () => readAuthority(config) !== null);

  const count = await new Promise((resolve, reject) => {
    request(
      `${net.apps.urls(NAME).preview}/api/clicks`,
      { ca: readAuthority(config)!.pem, agent: false, lookup: ((_h: string, o: { all?: boolean }, cb: (...a: unknown[]) => void) => (o.all ? cb(null, [{ address: "127.0.0.1", family: 4 }]) : cb(null, "127.0.0.1", 4))) as never },
      (res) => {
        let body = "";
        res.on("data", (d: Buffer) => (body += d.toString())).on("end", () => resolve(JSON.parse(body)));
      },
    ).on("error", reject).end();
  });
  expect(count).toEqual({ count: 3 });
  expect(await net.repos.log(NAME)).toEqual(history);
}, 300_000);

it("changes nothing when the old name can't be used", async () => {
  const text = 'lanHost = "192.168.1.20"\n';
  writeFileSync(configFile, text);
  for (const command of ["conversion", "check", "write-config"]) {
    await expect(helper(command)).rejects.toThrow(/is an address; apps need names under it[\s\S]*install\.sh --network NAME/);
  }
  expect(readFileSync(configFile, "utf8")).toBe(text);
  await helper("write-config", "box.home.arpa");
  expect(readFileSync(configFile, "utf8")).toBe('networkHost = "box.home.arpa"\n');
});
