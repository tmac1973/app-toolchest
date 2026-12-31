import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { testAuthority, type TestAuthority } from "../testing/certificate.test-helper.js";
import { checkCertificateFiles, type CertificateFiles } from "./files.js";
import { CertificateWatch } from "./watch.js";

const DAY = 86_400_000;
const inDays = (n: number) => new Date(Date.now() + n * DAY);
let dir: string;
let ca: TestAuthority;
let good: { cert: string; key: string };
let renewed: { cert: string; key: string };
let files: CertificateFiles;

const put = (f: { cert?: string; key?: string }) => {
  if (f.cert !== undefined) writeFileSync(files.certFile, f.cert);
  if (f.key !== undefined) writeFileSync(files.keyFile, f.key);
};

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "tc-cert-"));
  ca = testAuthority(join(dir, "ca"));
  good = ca.issue("box.lan", "*.box.lan");
  renewed = ca.issue("box.lan", "*.box.lan");
  files = { certFile: join(dir, "server.crt"), keyFile: join(dir, "server.key"), host: "box.lan", wildcard: true };
});
beforeEach(() => put(good));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("checkCertificateFiles", () => {
  const check = (now?: Date) => checkCertificateFiles(files, now);

  it("accepts a certificate for the host and its apps, with or without a chain", () => {
    const alone = check();
    expect(alone.fingerprint).toMatch(/^([0-9A-F]{2}:){31}[0-9A-F]{2}$/);
    put({ cert: good.cert + ca.pem });
    expect(check()).toMatchObject({ fingerprint: alone.fingerprint, expires: alone.expires });
    expect(check().contents).not.toBe(alone.contents);
  });

  it("names what is wrong", () => {
    expect(() => check(inDays(91))).toThrow(/server\.crt expired on \d{4}-/);
    expect(() => check(inDays(-1))).toThrow(/not valid before/);
    put({ key: renewed.key });
    expect(check).toThrow(/does not belong to the first certificate/);
    put({ cert: ca.pem + good.cert, key: good.key });
    expect(check).toThrow(/has to come first/);
    put({ cert: "nothing" });
    expect(check).toThrow(/server\.crt is not a certificate in PEM format/);
    put({ cert: good.cert, key: "nothing" });
    expect(check).toThrow(/server\.key is not a private key in PEM format/);
    execFileSync("openssl", ["ec", "-aes256", "-passout", "pass:x", "-out", files.keyFile], { input: good.key, stdio: ["pipe", "ignore", "ignore"] });
    expect(check).toThrow(/protected with a password/);
  });

  it("wants only the host or its address with a port per app", () => {
    const only = (host: string) => () => checkCertificateFiles({ ...files, host, wildcard: false });
    put(ca.issue("box.lan"));
    expect(only("box.lan")).not.toThrow();
    put(ca.issue("192.168.1.20"));
    expect(only("192.168.1.20")).not.toThrow();
    expect(only("192.168.1.21")).toThrow(/does not cover 192\.168\.1\.21\. /);
    expect(only("box.lan")).toThrow(/does not cover box\.lan\. /);
  });

  it("wants the host and the wildcard", () => {
    put(ca.issue("box.lan"));
    expect(check).toThrow(/does not cover \*\.box\.lan\. It is for: DNS:box\.lan/);
    put(ca.issue("*.box.lan"));
    expect(check).toThrow(/does not cover box\.lan\./);
    put(ca.issue("other.lan"));
    expect(check).toThrow(/does not cover box\.lan and \*\.box\.lan/);
  });

  it("says when a file is missing or can't be read", () => {
    expect(() => checkCertificateFiles({ ...files, keyFile: join(dir, "nope") })).toThrow(/The key .*nope does not exist/);
    chmodSync(files.keyFile, 0);
    try {
      if (process.getuid?.() !== 0) expect(check).toThrow(/The key .* can't be read by this user/);
    } finally {
      chmodSync(files.keyFile, 0o600);
    }
  });
});

describe("CertificateWatch", () => {
  /** A Caddy that reads the files when told to. */
  function watch(o: { reload?: () => Promise<void> } = {}) {
    let now = new Date();
    let served = checkCertificateFiles(files);
    const log: string[] = [];
    const reload = vi.fn(o.reload ?? (() => Promise.resolve(void (served = checkCertificateFiles(files, now)))));
    const w = new CertificateWatch({ files, reload, inUse: () => Promise.resolve(served), now: () => now, log: (l) => log.push(l) });
    return { w, reload, log, setNow: (d: Date) => (now = d) };
  }

  it("reloads once per change, and not for files Caddy has already", async () => {
    const { w, reload } = watch();
    await w.check();
    expect(reload).not.toHaveBeenCalled();
    put(renewed);
    await Promise.all([w.check(), w.check()]);
    await w.check();
    expect(reload).toHaveBeenCalledOnce();
    // A new chain for the same certificate counts too.
    put({ cert: renewed.cert + ca.pem });
    await w.check();
    expect(reload).toHaveBeenCalledTimes(2);
    expect(w.warning()).toBeNull();
  });

  it("picks up a certificate that changed while the manager was down", async () => {
    const { w, reload } = watch();
    put(renewed);
    await w.check();
    expect(reload).toHaveBeenCalledOnce();
  });

  it("leaves bad files alone, says why once, and recovers", async () => {
    const { w, reload, log } = watch();
    await w.check();
    // Half way through a renewal.
    put({ cert: renewed.cert });
    await w.check();
    await w.check();
    expect(reload).not.toHaveBeenCalled();
    expect(log).toEqual([expect.stringContaining("does not belong")]);
    expect(w.warning()).toContain("does not belong");
    put({ key: renewed.key });
    await w.check();
    expect(reload).toHaveBeenCalledOnce();
    expect(w.warning()).toBeNull();
  });

  it("tries again after Caddy could not be reached", async () => {
    let up = false;
    const { w, reload } = watch({ reload: () => (up ? Promise.reject(new Error("second")) : Promise.reject(new Error("first"))) });
    await w.check();
    put(renewed);
    await w.check();
    expect(w.warning()).toContain("first");
    up = true;
    await w.check();
    expect(w.warning()).toContain("second");
    expect(reload).toHaveBeenCalledTimes(2);
  });

  it("warns from 14 days before the certificate in use expires", async () => {
    const { w, setNow } = watch();
    await w.check();
    setNow(inDays(75));
    expect(w.warning()).toBeNull();
    setNow(inDays(77));
    expect(w.warning()).toMatch(/expires on \d{4}-\d\d-\d\d\. Put a new one in/);
    setNow(inDays(91));
    expect(w.warning()).toMatch(/certificate in use expired on/);
  });
});
