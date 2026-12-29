import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buffer } from "node:stream/consumers";
import { gzipSync } from "node:zlib";
import { pack } from "tar-stream";
import { afterEach, beforeEach, expect, it } from "vitest";
import { newGitToken } from "../git/tokens.js";
import { scanForSecrets } from "./secret-scan.js";

let dir: string;
beforeEach(() => (dir = mkdtempSync(join(tmpdir(), "tc-scan-"))));
afterEach(() => rmSync(dir, { recursive: true }));

const secrets = { "agent token": "a-Secret_token-0123456789", password: "hunter2hunter2" };
const scan = () => scanForSecrets(dir, secrets);

async function tar(files: Record<string, string | Buffer>): Promise<Buffer> {
  const p = pack();
  for (const [name, content] of Object.entries(files)) p.entry({ name }, content);
  p.finalize();
  return buffer(p);
}

const noise = () => randomBytes(300_000);

it("finds a token inside a compressed layer of a saved image", async () => {
  const layer = async (config: string) => gzipSync(await tar({ "app/big.bin": noise(), "app/config.js": config, "app/more.bin": noise() }));
  const image = async (config: string) => tar({ "aaa/layer.tar": await layer("nothing"), "bbb/layer.tar": await layer(config), "manifest.json": "[]" });
  writeFileSync(join(dir, "README.md"), "Nothing here");
  writeFileSync(join(dir, "image.tar"), await image("const url = 1;"));
  expect(await scan()).toBeNull();
  writeFileSync(join(dir, "image.tar"), await image(`const t = "${secrets["agent token"]}";`));
  expect(await scan()).toEqual({ what: "agent token", where: "image.tar!bbb/layer.tar!app/config.js" });
  writeFileSync(join(dir, "image.tar"), await image(`git clone http://x:${newGitToken()}@host`));
  expect(await scan()).toMatchObject({ what: "git token" });
});

it("finds a secret that lies across two chunks, and in a small file", async () => {
  // Files are read 64 KiB at a time.
  writeFileSync(join(dir, "data.db"), Buffer.concat([Buffer.alloc(65_530, 1), Buffer.from(secrets.password), noise()]));
  expect(await scan()).toEqual({ what: "password", where: "data.db" });
  writeFileSync(join(dir, "data.db"), secrets.password);
  expect(await scan()).toEqual({ what: "password", where: "data.db" });
});

it("gets through damaged archives and what follows an archive", async () => {
  const good = await tar({ a: noise() });
  writeFileSync(join(dir, "cut.tar"), good.subarray(0, 100_000));
  writeFileSync(join(dir, "cut.tar.gz"), gzipSync(good).subarray(0, 100_000));
  writeFileSync(join(dir, "fake.gz"), Buffer.concat([Buffer.from([0x1f, 0x8b]), noise()]));
  expect(await scan()).toBeNull();
  writeFileSync(join(dir, "z.tar"), Buffer.concat([good, Buffer.alloc(4096), noise(), noise(), Buffer.from(secrets.password)]));
  expect(await scan()).toEqual({ what: "password", where: "z.tar" });
});

it("stops when the job is cancelled", async () => {
  writeFileSync(join(dir, "f"), noise());
  await expect(scanForSecrets(dir, secrets, AbortSignal.abort())).rejects.toThrow();
});
