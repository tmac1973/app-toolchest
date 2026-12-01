import type { Readable } from "node:stream";

/** Call `onLine` for every complete line on `stream` (and a trailing partial line at end). */
export function forEachLine(stream: Readable, onLine: (line: string) => void): void {
  const decoder = new TextDecoder("utf-8");
  let partial = "";
  stream.on("data", (chunk: Buffer) => {
    const text = partial + decoder.decode(chunk, { stream: true });
    const lines = text.split("\n");
    partial = lines.pop() ?? "";
    for (const l of lines) onLine(l.endsWith("\r") ? l.slice(0, -1) : l);
  });
  stream.on("end", () => {
    const rest = partial + decoder.decode();
    if (rest) onLine(rest);
  });
}
