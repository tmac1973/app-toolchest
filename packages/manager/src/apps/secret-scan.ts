import { createReadStream } from "node:fs";
import { readdir } from "node:fs/promises";
import { join, relative } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { createGunzip } from "node:zlib";
import { extract } from "tar-stream";
import { GIT_TOKEN_PREFIX } from "../git/tokens.js";

/** Longer than any secret, so one that lies across two chunks is still found. */
const OVERLAP = 256;
/** An archive in a layer in an image in a bundle, and some to spare. */
const MAX_DEPTH = 6;

export interface Found {
  what: string;
  /** The file, with the archives it is in: `image.tar!layer.tar!app/config.js`. */
  where: string;
}

/**
 * Look for secrets in every file under `dir`, also inside tar and gzip files,
 * so in every layer of a saved image. Returns the first one found.
 */
export async function scanForSecrets(dir: string, secrets: Record<string, string>, signal?: AbortSignal): Promise<Found | null> {
  const scanner = new Scanner(secrets, signal);
  for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const file = join(entry.parentPath, entry.name);
    await scanner.scan(relative(dir, file), createReadStream(file), 0);
    if (scanner.found) return scanner.found;
  }
  return null;
}

class Scanner {
  found: Found | null = null;
  private readonly patterns: [string, RegExp][];

  constructor(
    secrets: Record<string, string>,
    private readonly signal: AbortSignal | undefined,
  ) {
    this.patterns = [
      ...Object.entries(secrets).map(([what, value]): [string, RegExp] => [what, new RegExp(value.replace(/[^A-Za-z0-9]/g, "\\$&"))]),
      ["git token", new RegExp(`${GIT_TOKEN_PREFIX}[0-9A-Za-z]{43}`)],
    ];
  }

  /** Searches the bytes as they are and, if they are an archive, also what is in it. */
  async scan(where: string, source: AsyncIterable<unknown>, depth: number): Promise<void> {
    let tail = "";
    let hit: Found | null = null;
    let head: Buffer | null = Buffer.alloc(0);
    let inner: { input: PassThrough; done: Promise<void>; closed: boolean } | null = null;

    const feed = async (chunk: Buffer) => {
      if (inner && !inner.closed && !inner.input.write(chunk)) {
        const { input, done } = inner;
        await Promise.race([new Promise((r) => input.once("drain", r)), done]);
      }
    };
    const begin = async (start: Buffer) => {
      const open = depth < MAX_DEPTH ? opener(start) : null;
      if (open) {
        const input = new PassThrough();
        const state = { input, done: Promise.resolve(), closed: false };
        input.on("error", () => {});
        // Not every file that looks like an archive is a sound one. Its bytes are searched all the same.
        const close = () => {
          state.closed = true;
          input.resume();
        };
        state.done = this[open](where, input, depth).then(close, close);
        inner = state;
      }
      await feed(start);
    };

    for await (const data of source) {
      // Only the outermost level stops early: leaving an archive half read can leave its reader waiting for ever.
      if (depth === 0) {
        this.signal?.throwIfAborted();
        if (this.found) return;
      } else if (this.found) continue;
      const chunk = data as Buffer;
      const text = tail + chunk.toString("latin1");
      for (const [what, pattern] of this.patterns) if (pattern.test(text)) hit ??= { what, where };
      tail = text.slice(-OVERLAP);
      if (head === null) {
        await feed(chunk);
      } else {
        head = Buffer.concat([head, chunk]);
        if (head.length < 512) continue;
        await begin(head);
        head = null;
      }
      // In an archive, the file inside it is the better answer, and it comes later.
      if (hit && !inner) this.found ??= hit;
    }
    if (head?.length) await begin(head);
    const last = inner as { input: PassThrough; done: Promise<void> } | null;
    last?.input.end();
    await last?.done;
    if (hit) this.found ??= hit;
  }

  private async gzip(where: string, input: Readable, depth: number): Promise<void> {
    const out = createGunzip();
    input.pipe(out);
    await this.scan(where, out, depth + 1);
  }

  private async tar(where: string, input: Readable, depth: number): Promise<void> {
    const entries = extract();
    input.pipe(entries);
    for await (const entry of entries) await this.scan(`${where}!${entry.header.name}`, entry, depth + 1);
  }
}

function opener(start: Buffer): "gzip" | "tar" | null {
  if (start[0] === 0x1f && start[1] === 0x8b) return "gzip";
  return start.subarray(257, 262).toString("latin1") === "ustar" ? "tar" : null;
}
