import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { PodmanClient } from "./client.js";

it.each([
  ["with the headers", ["HTTP/1.1 101 UPGRADED\r\n\r\nfirst second"]],
  ["after them", ["HTTP/1.1 101 UPGRADED\r\n\r\n", "first second"]],
  ["in the middle of them", ["HTTP/1.1 101 UPGR", "ADED\r\n\r\nfirst ", "second"]],
])("hijack keeps output that arrives %s", async (_when, parts) => {
  const dir = mkdtempSync(join(tmpdir(), "tc-hijack-"));
  const path = join(dir, "sock");
  const server = createServer((socket) => {
    socket.once("data", () => {
      void (async () => {
        for (const part of parts) {
          socket.write(part);
          await new Promise((r) => setTimeout(r, 20));
        }
        socket.end();
      })();
    });
  });
  await new Promise<void>((r) => server.listen(path, r));
  const client = new PodmanClient(path);
  try {
    // As exec reads it, and as the web terminal does.
    const iterated = await client.hijack("/exec/1/start", {});
    let text = "";
    for await (const chunk of iterated) text += String(chunk);
    expect(text).toBe("first second");

    const listened = await client.hijack("/exec/1/start", {});
    text = "";
    await new Promise<void>((done) => {
      listened.on("data", (chunk) => (text += String(chunk)));
      listened.on("close", done);
    });
    expect(text).toBe("first second");
  } finally {
    await client.close();
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
