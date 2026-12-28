import type { LogLine, LogSource } from "@toolchest/shared/agent-api";

interface Stored extends LogLine {
  seq: number;
}

/** Fixed-capacity ring buffer. */
class Ring<T> {
  private items: (T | undefined)[];
  private start = 0;
  private size = 0;

  constructor(private readonly capacity: number) {
    this.items = new Array<T | undefined>(capacity);
  }

  push(item: T): void {
    const idx = (this.start + this.size) % this.capacity;
    this.items[idx] = item;
    if (this.size < this.capacity) this.size++;
    else this.start = (this.start + 1) % this.capacity;
  }

  toArray(): T[] {
    const out: T[] = [];
    for (let i = 0; i < this.size; i++) out.push(this.items[(this.start + i) % this.capacity] as T);
    return out;
  }
}

/** Per-source ring buffers of recent output lines. */
export class LogStore {
  /** Created on first use: the processes differ per template. */
  private readonly rings = new Map<LogSource, Ring<Stored>>();
  private seq = 0;

  constructor(
    private readonly capacity = 5000,
    private readonly echo: ((line: LogLine) => void) | null = null,
    private readonly now: () => number = Date.now,
  ) {}

  append(source: LogSource, stream: "stdout" | "stderr", text: string): void {
    const line: Stored = { ts: this.now(), source, stream, text, seq: this.seq++ };
    let ring = this.rings.get(source);
    if (!ring) this.rings.set(source, (ring = new Ring<Stored>(this.capacity)));
    ring.push(line);
    this.echo?.(line);
  }

  /** Lines from one source or `all`, oldest first, after `since` (ms), limited to the last `tail`. */
  query(opts: { source?: LogSource; since?: number | undefined; tail?: number } = {}): LogLine[] {
    const sources = !opts.source || opts.source === "all" ? [...this.rings.keys()] : [opts.source];
    let lines = sources.flatMap((s) => this.rings.get(s)?.toArray() ?? []);
    if (sources.length > 1) lines.sort((a, b) => a.seq - b.seq);
    if (opts.since !== undefined) {
      const since = opts.since;
      lines = lines.filter((l) => l.ts > since);
    }
    if (opts.tail !== undefined) lines = lines.slice(-opts.tail);
    return lines.map((l) => ({ ts: l.ts, source: l.source, stream: l.stream, text: l.text }));
  }
}

/** Echo to the agent's stdout with a `[source]` prefix, so `podman logs` shows everything. */
export function echoToStdout(line: LogLine): void {
  const out = line.stream === "stderr" ? process.stderr : process.stdout;
  out.write(`[${line.source}] ${line.text}\n`);
}
