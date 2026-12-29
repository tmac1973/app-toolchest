import { mkdtempSync, rmSync } from "node:fs";
import { request, type ClientRequest, type IncomingMessage, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { freePort, insertAppRow, makeDeps, startManager, type TestDeps } from "../testing/stack.test-helper.js";
import { createGitToken } from "./tokens.js";

const NAME = "notes";
let root: string;
let deps: TestDeps;
let server: Server;
let authorization: string;

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "tc-githttp-"));
  deps = makeDeps({ TC_DATA_DIR: root, TC_LISTEN: `127.0.0.1:${await freePort()}` });
  insertAppRow(deps, NAME);
  await deps.repos.initEmpty(NAME);
  ({ server } = await startManager(deps));
  authorization = `Basic ${Buffer.from(`git:${createGitToken(deps.db, NAME, { kind: "personal", label: "t" }).token}`).toString("base64")}`;
});
afterAll(() => {
  server.close();
  rmSync(root, { recursive: true, force: true });
});

/** Begin a push whose body is still being sent. */
function beginPush(): { req: ClientRequest; answer: Promise<IncomingMessage> } {
  const req = request(`http://${deps.config.listen}/git/${NAME}.git/git-receive-pack`, {
    method: "POST",
    headers: { authorization, "content-type": "application/x-git-receive-pack-request", "transfer-encoding": "chunked" },
  });
  const answer = new Promise<IncomingMessage>((resolve, reject) => req.on("response", resolve).on("error", reject));
  answer.catch(() => {});
  req.write("00");
  return { req, answer };
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("git over HTTP", () => {
  it("does not answer a push before it has all of it, because Caddy would cut the rest off", async () => {
    const { req, answer } = beginPush();
    let answered = false;
    void answer.then(() => (answered = true));
    await sleep(500);
    expect(answered).toBe(false);
    req.end("00");
    const res = await answer;
    res.resume();
    expect(res.statusCode).toBe(200);
  });

  it("carries on after a client disappears in the middle of a push", async () => {
    // Without care this is an uncaught error, which would end the manager; Vitest reports those.
    const { req } = beginPush();
    await sleep(300);
    req.destroy();
    await sleep(300);
    expect((await fetch(`http://${deps.config.listen}/healthz`)).status).toBe(200);
  });
});
