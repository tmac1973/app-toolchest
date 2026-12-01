/**
 * Decoder for the Docker/Podman multiplexed stream format used by attach,
 * exec and logs when there is no TTY. Each frame is an 8-byte header —
 * [stream type, 0, 0, 0, size as uint32 big-endian] — followed by `size`
 * bytes of payload. Stream type 0 = stdin, 1 = stdout, 2 = stderr.
 */
export interface Frame {
  stream: "stdin" | "stdout" | "stderr";
  data: Buffer;
}

const HEADER = 8;
const STREAMS = ["stdin", "stdout", "stderr"] as const;

export class Demuxer {
  private buf: Buffer = Buffer.alloc(0);

  /** Feed bytes; returns every frame completed by this chunk. */
  push(chunk: Buffer): Frame[] {
    this.buf = this.buf.length === 0 ? chunk : Buffer.concat([this.buf, chunk]);
    const frames: Frame[] = [];
    while (this.buf.length >= HEADER) {
      const type = this.buf[0]!;
      const size = this.buf.readUInt32BE(4);
      if (this.buf.length < HEADER + size) break;
      const stream = STREAMS[type];
      if (!stream) throw new Error(`Bad stream frame type ${type}`);
      frames.push({ stream, data: this.buf.subarray(HEADER, HEADER + size) });
      this.buf = this.buf.subarray(HEADER + size);
    }
    return frames;
  }

  /** Bytes of an incomplete frame still waiting for more input. */
  get pending(): number {
    return this.buf.length;
  }
}

/**
 * Splits a byte stream into lines without breaking multi-byte characters.
 * Holds back a trailing partial line until `flush`.
 */
export class LineSplitter {
  private partial = "";
  private readonly decoder = new TextDecoder("utf-8");

  push(data: Buffer): string[] {
    const text = this.partial + this.decoder.decode(data, { stream: true });
    const lines = text.split("\n");
    this.partial = lines.pop() ?? "";
    return lines.map(stripCr);
  }

  flush(): string[] {
    const rest = this.partial + this.decoder.decode();
    this.partial = "";
    return rest === "" ? [] : [stripCr(rest)];
  }
}

function stripCr(line: string): string {
  return line.endsWith("\r") ? line.slice(0, -1) : line;
}
