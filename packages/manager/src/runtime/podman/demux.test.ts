import { describe, expect, it } from "vitest";
import { Demuxer, LineSplitter } from "./demux.js";

function frame(type: number, text: string): Buffer {
  const payload = Buffer.from(text);
  const header = Buffer.alloc(8);
  header[0] = type;
  header.writeUInt32BE(payload.length, 4);
  return Buffer.concat([header, payload]);
}

describe("Demuxer", () => {
  it("decodes interleaved stdout and stderr frames in one chunk", () => {
    const d = new Demuxer();
    const frames = d.push(Buffer.concat([frame(1, "out1\n"), frame(2, "err1\n"), frame(1, "out2\n")]));
    expect(frames.map((f) => [f.stream, f.data.toString()])).toEqual([
      ["stdout", "out1\n"],
      ["stderr", "err1\n"],
      ["stdout", "out2\n"],
    ]);
    expect(d.pending).toBe(0);
  });

  it("handles frames split across chunks at every byte offset", () => {
    const all = Buffer.concat([frame(1, "hello "), frame(2, "world"), frame(1, "!")]);
    for (let cut = 1; cut < all.length; cut++) {
      const d = new Demuxer();
      const frames = [...d.push(all.subarray(0, cut)), ...d.push(all.subarray(cut))];
      expect(frames.map((f) => f.data.toString()).join("")).toBe("hello world!");
      expect(d.pending).toBe(0);
    }
  });

  it("keeps an incomplete frame pending", () => {
    const d = new Demuxer();
    expect(d.push(frame(1, "abcdef").subarray(0, 10))).toEqual([]);
    expect(d.pending).toBe(10);
  });

  it("handles empty frames", () => {
    expect(new Demuxer().push(frame(1, ""))).toEqual([{ stream: "stdout", data: Buffer.alloc(0) }]);
  });

  it("rejects an unknown stream type", () => {
    expect(() => new Demuxer().push(frame(7, "x"))).toThrow(/frame type 7/);
  });
});

describe("LineSplitter", () => {
  it("splits lines, strips CR, and holds a partial line", () => {
    const s = new LineSplitter();
    expect(s.push(Buffer.from("a\r\nb\npar"))).toEqual(["a", "b"]);
    expect(s.push(Buffer.from("tial\n"))).toEqual(["partial"]);
    expect(s.push(Buffer.from("tail"))).toEqual([]);
    expect(s.flush()).toEqual(["tail"]);
  });

  it("does not break a multi-byte character split across chunks", () => {
    const bytes = Buffer.from("héllo\n");
    const s = new LineSplitter();
    expect([...s.push(bytes.subarray(0, 2)), ...s.push(bytes.subarray(2))]).toEqual(["héllo"]);
  });
});
