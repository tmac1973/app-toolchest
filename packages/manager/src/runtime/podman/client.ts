import { connect, type Socket } from "node:net";
import type { Readable } from "node:stream";
import { Agent, request, type Dispatcher } from "undici";
import { RuntimeError } from "../types.js";

const API_BASE = "/v5.0.0/libpod";

type Query = Record<string, string | number | boolean | undefined>;

export interface RawResponse {
  status: number;
  body: Readable;
}

/** Minimal libpod REST client over the rootless Podman unix socket. */
export class PodmanClient {
  private readonly dispatcher: Agent;

  constructor(readonly socketPath: string) {
    this.dispatcher = new Agent({ connect: { socketPath } });
  }

  async close(): Promise<void> {
    await this.dispatcher.close();
  }

  /** Send a request and return the status and body stream. Body timeout is off (logs, builds). */
  async raw(
    method: Dispatcher.HttpMethod,
    path: string,
    opts: { query?: Query; json?: unknown; body?: Readable | Buffer; contentType?: string; signal?: AbortSignal } = {},
  ): Promise<RawResponse> {
    const headers: Record<string, string> = {};
    let body: string | Readable | Buffer | undefined;
    if (opts.json !== undefined) {
      headers["content-type"] = "application/json";
      body = JSON.stringify(opts.json);
    } else if (opts.body !== undefined) {
      headers["content-type"] = opts.contentType ?? "application/octet-stream";
      body = opts.body;
    }
    try {
      const res = await request(`http://podman${API_BASE}${path}${toQuery(opts.query)}`, {
        method,
        headers,
        body: body ?? null,
        dispatcher: this.dispatcher,
        bodyTimeout: 0,
        headersTimeout: 120_000,
        signal: opts.signal ?? null,
      });
      return { status: res.statusCode, body: res.body };
    } catch (err) {
      if ((err as Error).name === "AbortError") throw err;
      throw new RuntimeError(0, `Podman API unreachable at ${this.socketPath}: ${(err as Error).message}`, {
        cause: err,
      });
    }
  }

  /**
   * Request expecting JSON (or no body). Statuses in `ok` succeed; anything
   * else throws a RuntimeError carrying Podman's error message.
   */
  async json<T>(
    method: Dispatcher.HttpMethod,
    path: string,
    opts: { query?: Query; json?: unknown; ok?: number[] } = {},
  ): Promise<{ status: number; data: T | undefined }> {
    const res = await this.raw(method, path, opts);
    const text = await readText(res.body);
    const ok = opts.ok ?? [200, 201, 204];
    if (!ok.includes(res.status)) throw apiError(res.status, method, path, text);
    return { status: res.status, data: text ? (JSON.parse(text) as T) : undefined };
  }

  /**
   * Hijack a connection: send the request, then return the socket as a raw
   * duplex stream once the response headers arrive (exec start with stdin/TTY).
   */
  hijack(path: string, json: unknown): Promise<Socket> {
    return new Promise((resolve, reject) => {
      const socket = connect(this.socketPath);
      const payload = JSON.stringify(json);
      let head = Buffer.alloc(0);

      const onError = (err: Error) => {
        socket.destroy();
        reject(new RuntimeError(0, `Podman hijack failed: ${err.message}`, { cause: err }));
      };
      // Not "data": that lets the stream flow, and what arrives with the
      // headers would be gone before the caller listens.
      const onReadable = () => {
        for (let chunk: Buffer | null; (chunk = socket.read() as Buffer | null); ) head = Buffer.concat([head, chunk]);
        const end = head.indexOf("\r\n\r\n");
        if (end === -1) return;
        socket.off("readable", onReadable);
        socket.off("error", onError);
        const statusLine = head.subarray(0, head.indexOf("\r\n")).toString();
        const status = Number(statusLine.split(" ")[1]);
        const rest = head.subarray(end + 4);
        if (status !== 101 && status !== 200) {
          socket.destroy();
          reject(apiError(status, "POST", path, rest.toString()));
          return;
        }
        // Give the caller any stream bytes that arrived with the headers.
        if (rest.length > 0) socket.unshift(rest);
        resolve(socket);
      };

      socket.on("error", onError);
      socket.on("readable", onReadable);
      socket.once("connect", () => {
        socket.write(
          `POST ${API_BASE}${path} HTTP/1.1\r\n` +
            "Host: podman\r\n" +
            "Content-Type: application/json\r\n" +
            `Content-Length: ${Buffer.byteLength(payload)}\r\n` +
            "Connection: Upgrade\r\n" +
            "Upgrade: tcp\r\n\r\n" +
            payload,
        );
      });
    });
  }
}

function toQuery(query: Query | undefined): string {
  if (!query) return "";
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(query)) if (v !== undefined) params.set(k, String(v));
  const s = params.toString();
  return s ? `?${s}` : "";
}

export async function readText(body: Readable): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of body) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

function apiError(status: number, method: string, path: string, text: string): RuntimeError {
  let message = text.trim();
  try {
    const parsed = JSON.parse(text) as { message?: string; cause?: string };
    message = parsed.message ?? parsed.cause ?? message;
  } catch {
    // Not JSON; keep the raw text.
  }
  return new RuntimeError(status, `Podman ${method} ${path} → ${status}: ${message || "(no body)"}`);
}
