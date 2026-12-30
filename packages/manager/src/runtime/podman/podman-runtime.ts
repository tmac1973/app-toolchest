import { createReadStream, createWriteStream } from "node:fs";
import { lstat, readdir, readlink } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { pack, type Pack } from "tar-stream";
import {
  MANAGED_LABEL,
  RuntimeError,
  type BuildOptions,
  type ContainerInfo,
  type ContainerRuntime,
  type ContainerSpec,
  type ContainerState,
  type ExecOptions,
  type ExecResult,
  type LogLine,
  type LogOptions,
  type PortBinding,
  type TtyExec,
} from "../types.js";
import { PodmanClient, readText } from "./client.js";
import { Demuxer, LineSplitter } from "./demux.js";

interface InspectResponse {
  Name: string;
  State: { Status: string; StartedAt?: string; ExitCode?: number };
  /** The image's id, which stays the same when its tag moves to a newer build. */
  Image: string;
  Config?: { Labels?: Record<string, string> | null; Env?: string[] | null };
  HostConfig?: {
    PortBindings?: Record<string, { HostIp: string; HostPort: string }[] | null> | null;
    Memory?: number;
    CpuQuota?: number;
    CpuPeriod?: number;
    NanoCpus?: number;
  };
  Mounts?: { Type: string; Source: string; Destination: string; RW: boolean }[] | null;
}

interface ExecInspect {
  Running: boolean;
  ExitCode: number;
}

const KNOWN_STATES = new Set<ContainerState>(["created", "running", "paused", "restarting", "stopped", "exited"]);

/** `ContainerRuntime` backed by the rootless Podman libpod REST API. */
export class PodmanRuntime implements ContainerRuntime {
  private readonly client: PodmanClient;

  constructor(socketPath: string) {
    this.client = new PodmanClient(socketPath);
  }

  close(): Promise<void> {
    return this.client.close();
  }

  // ---- images ----

  async buildImage(contextDir: string, tag: string, onLog?: (line: string) => void, opts: BuildOptions = {}): Promise<void> {
    const tar = await packDirectory(contextDir);
    const res = await this.client.raw("POST", "/build", {
      query: { t: tag, dockerfile: "Containerfile", rm: true, forcerm: true, layers: !opts.once, ...(opts.args ? { buildargs: JSON.stringify(opts.args) } : {}) },
      body: Readable.from(tar),
      contentType: "application/x-tar",
      ...(opts.signal ? { signal: opts.signal } : {}),
    });
    const error = await consumeJsonStream(res.body, onLog);
    if (res.status !== 200 || error) {
      throw new RuntimeError(res.status === 200 ? 500 : res.status, `Image build for ${tag} failed: ${error ?? "HTTP " + res.status}`);
    }
    if (!(await this.imageExists(tag))) {
      throw new RuntimeError(500, `Image build for ${tag} finished but the image does not exist`);
    }
  }

  async saveImage(ref: string, file: string, signal?: AbortSignal): Promise<void> {
    const res = await this.client.raw("GET", `/images/${encodeURIComponent(ref)}/get`, {
      query: { format: "docker-archive" },
      ...(signal ? { signal } : {}),
    });
    if (res.status !== 200) throw new RuntimeError(res.status, `Saving ${ref} failed: ${await readText(res.body)}`);
    await pipeline(res.body, createWriteStream(file, { mode: 0o600 }));
  }

  async imageExists(ref: string): Promise<boolean> {
    const { status } = await this.client.json("GET", `/images/${encodeURIComponent(ref)}/exists`, {
      ok: [204, 404],
    });
    return status === 204;
  }

  async pullImage(ref: string, onLog?: (line: string) => void): Promise<void> {
    const res = await this.client.raw("POST", "/images/pull", { query: { reference: ref, policy: "missing" } });
    const error = await consumeJsonStream(res.body, onLog);
    if (res.status !== 200 || error) {
      throw new RuntimeError(res.status === 200 ? 500 : res.status, `Pull of ${ref} failed: ${error ?? "HTTP " + res.status}`);
    }
  }

  async removeImage(ref: string): Promise<void> {
    await this.client.json("DELETE", `/images/${encodeURIComponent(ref)}`, {
      query: { force: true },
      ok: [200, 404],
    });
  }

  // ---- containers ----

  async createContainer(spec: ContainerSpec): Promise<void> {
    const body: Record<string, unknown> = {
      name: spec.name,
      image: spec.image,
      env: spec.env ?? {},
      labels: { ...spec.labels, [MANAGED_LABEL]: "true" },
      mounts: (spec.binds ?? []).map((b) => ({
        type: "bind",
        source: b.hostPath,
        destination: b.containerPath,
        // "z": where SELinux is enforced (Fedora, Rocky Linux), a container may only use files that have its
        // label. Podman sets it on the whole directory, and does nothing on other systems. Not "Z", which
        // would lock out the other containers of an app: an export reads what the running one has mounted.
        options: b.readOnly ? ["ro", "z"] : ["z"],
      })),
      portmappings: (spec.ports ?? []).map((p) => ({
        host_ip: p.hostIp,
        host_port: p.hostPort,
        container_port: p.containerPort,
        protocol: "tcp",
      })),
    };
    if (spec.command) body.command = spec.command;
    if (spec.entrypoint) body.entrypoint = spec.entrypoint;
    if (spec.offline) body.netns = { nsmode: "none" };
    const limits: Record<string, unknown> = {};
    if (spec.memoryMb) limits.memory = { limit: spec.memoryMb * 1024 * 1024 };
    if (spec.cpus) limits.cpu = { quota: Math.round(spec.cpus * 100_000), period: 100_000 };
    if (Object.keys(limits).length > 0) body.resource_limits = limits;

    await this.client.json("POST", "/containers/create", { json: body, ok: [201] });
  }

  async start(name: string): Promise<void> {
    await this.client.json("POST", `/containers/${enc(name)}/start`, { ok: [204, 304] });
  }

  async stop(name: string, timeoutSec = 10): Promise<void> {
    await this.client.json("POST", `/containers/${enc(name)}/stop`, {
      query: { timeout: timeoutSec },
      ok: [204, 304],
    });
  }

  async rename(from: string, to: string): Promise<void> {
    await this.client.json("POST", `/containers/${enc(from)}/rename`, { query: { name: to }, ok: [204] });
  }

  async remove(name: string): Promise<void> {
    await this.client.json("DELETE", `/containers/${enc(name)}`, {
      query: { force: true, timeout: 5, v: true },
      ok: [200, 204, 404],
    });
  }

  async inspect(name: string): Promise<ContainerInfo | null> {
    const { status, data } = await this.client.json<InspectResponse>("GET", `/containers/${enc(name)}/json`, {
      ok: [200, 404],
    });
    if (status === 404 || !data) return null;
    return parseInspect(data);
  }

  async spec(name: string): Promise<ContainerSpec | null> {
    const { status, data } = await this.client.json<InspectResponse>("GET", `/containers/${enc(name)}/json`, {
      ok: [200, 404],
    });
    if (status === 404 || !data) return null;
    const { ports, labels } = parseInspect(data);
    const { Memory: memory, CpuQuota: quota, CpuPeriod: period, NanoCpus: nano } = data.HostConfig ?? {};
    const cpus = nano ? nano / 1e9 : quota && period && quota > 0 ? quota / period : undefined;
    return {
      name: data.Name.replace(/^\//, ""),
      image: data.Image,
      env: Object.fromEntries(
        (data.Config?.Env ?? []).map((e) => {
          const eq = e.indexOf("=");
          return eq === -1 ? [e, ""] : [e.slice(0, eq), e.slice(eq + 1)];
        }),
      ),
      binds: (data.Mounts ?? [])
        .filter((m) => m.Type === "bind")
        .map((m) => ({ hostPath: m.Source, containerPath: m.Destination, ...(m.RW ? {} : { readOnly: true }) })),
      ports,
      labels,
      ...(memory ? { memoryMb: Math.round(memory / 1024 / 1024) } : {}),
      ...(cpus ? { cpus } : {}),
    };
  }

  async list(labels: Record<string, string> = {}): Promise<string[]> {
    const filters = { label: Object.entries(labels).map(([k, v]) => `${k}=${v}`) };
    const { data } = await this.client.json<{ Names: string[] }[]>("GET", "/containers/json", {
      query: { all: true, filters: JSON.stringify(filters) },
    });
    return (data ?? []).map((c) => c.Names[0] ?? "").filter(Boolean);
  }

  async *logs(name: string, opts: LogOptions = {}): AsyncIterable<LogLine> {
    const res = await this.client.raw("GET", `/containers/${enc(name)}/logs`, {
      query: {
        stdout: true,
        stderr: true,
        follow: opts.follow ?? false,
        since: opts.since ? Math.floor(opts.since.getTime() / 1000) : undefined,
        tail: opts.tail,
      },
      ...(opts.signal ? { signal: opts.signal } : {}),
    });
    if (res.status !== 200) {
      throw new RuntimeError(res.status, `Logs for ${name} failed: ${await readText(res.body)}`);
    }
    const demux = new Demuxer();
    const splitters = { stdout: new LineSplitter(), stderr: new LineSplitter() };
    try {
      for await (const chunk of res.body) {
        for (const frame of demux.push(chunk as Buffer)) {
          if (frame.stream === "stdin") continue;
          for (const text of splitters[frame.stream].push(frame.data)) yield { stream: frame.stream, text };
        }
      }
    } catch (err) {
      if (!opts.signal?.aborted) throw err;
    }
    for (const stream of ["stdout", "stderr"] as const) {
      for (const text of splitters[stream].flush()) yield { stream, text };
    }
  }

  // ---- exec ----

  async exec(name: string, cmd: string[], opts: ExecOptions = {}): Promise<ExecResult> {
    const stdin = opts.stdin;
    const id = await this.createExec(name, cmd, { ...opts, tty: false, stdin: stdin !== undefined });

    const run = async (): Promise<{ stdout: string; stderr: string }> => {
      let source: AsyncIterable<unknown>;
      if (stdin !== undefined) {
        const socket = await this.client.hijack(`/exec/${id}/start`, { Detach: false, Tty: false });
        socket.end(stdin);
        source = socket;
      } else {
        const res = await this.client.raw("POST", `/exec/${id}/start`, { json: { Detach: false, Tty: false } });
        if (res.status !== 200) throw new RuntimeError(res.status, `Exec start failed: ${await readText(res.body)}`);
        source = res.body;
      }
      const demux = new Demuxer();
      const out: Buffer[] = [];
      const err: Buffer[] = [];
      for await (const chunk of source) {
        for (const frame of demux.push(chunk as Buffer)) {
          if (frame.stream === "stdout") out.push(frame.data);
          else if (frame.stream === "stderr") err.push(frame.data);
        }
      }
      return { stdout: Buffer.concat(out).toString("utf8"), stderr: Buffer.concat(err).toString("utf8") };
    };

    const output = opts.timeoutMs ? await withTimeout(run(), opts.timeoutMs, `exec in ${name}`) : await run();
    return { ...output, exitCode: await this.waitExec(id) };
  }

  async execTty(name: string, cmd: string[], opts: Omit<ExecOptions, "stdin"> = {}): Promise<TtyExec> {
    const id = await this.createExec(name, cmd, { ...opts, tty: true, stdin: true });
    const stream = await this.client.hijack(`/exec/${id}/start`, { Detach: false, Tty: true });
    return { execId: id, stream, exitCode: () => this.waitExec(id) };
  }

  async resizeExec(execId: string, cols: number, rows: number): Promise<void> {
    await this.client.json("POST", `/exec/${enc(execId)}/resize`, {
      query: { h: rows, w: cols },
      ok: [200, 201, 204],
    });
  }

  private async createExec(
    name: string,
    cmd: string[],
    opts: { env?: Record<string, string>; cwd?: string; tty: boolean; stdin: boolean },
  ): Promise<string> {
    const { data } = await this.client.json<{ Id: string }>("POST", `/containers/${enc(name)}/exec`, {
      json: {
        Cmd: cmd,
        AttachStdout: true,
        AttachStderr: true,
        AttachStdin: opts.stdin,
        Tty: opts.tty,
        Env: Object.entries(opts.env ?? {}).map(([k, v]) => `${k}=${v}`),
        ...(opts.cwd ? { WorkingDir: opts.cwd } : {}),
      },
      ok: [201],
    });
    if (!data?.Id) throw new RuntimeError(500, "Exec create returned no id");
    return data.Id;
  }

  /** Output ends slightly before Podman records the exit code; poll briefly. */
  private async waitExec(id: string): Promise<number> {
    for (let i = 0; ; i++) {
      const { data } = await this.client.json<ExecInspect>("GET", `/exec/${enc(id)}/json`);
      if (data && !data.Running) return data.ExitCode;
      await sleep(Math.min(25 * 2 ** i, 500));
    }
  }
}

function enc(s: string): string {
  return encodeURIComponent(s);
}

function parseInspect(data: InspectResponse): ContainerInfo {
  const status = data.State.Status as ContainerState;
  const startedRaw = data.State.StartedAt;
  const started = startedRaw ? new Date(startedRaw) : null;
  const ports: PortBinding[] = [];
  for (const [key, bindings] of Object.entries(data.HostConfig?.PortBindings ?? {})) {
    const containerPort = Number(key.split("/")[0]);
    for (const b of bindings ?? []) {
      ports.push({ hostIp: b.HostIp, hostPort: Number(b.HostPort), containerPort });
    }
  }
  return {
    name: data.Name.replace(/^\//, ""),
    state: KNOWN_STATES.has(status) ? status : "unknown",
    // Podman reports year 1 for containers that never started.
    startedAt: started && started.getUTCFullYear() > 1 ? started : null,
    exitCode: data.State.ExitCode ?? null,
    ports,
    labels: data.Config?.Labels ?? {},
  };
}

/**
 * Read a newline-delimited JSON progress stream (build, pull). Forwards
 * `stream` text to `onLog`; returns the first `error` message, if any.
 */
async function consumeJsonStream(body: Readable, onLog?: (line: string) => void): Promise<string | undefined> {
  const splitter = new LineSplitter();
  let error: string | undefined;
  const handle = (line: string) => {
    if (!line.trim()) return;
    let msg: { stream?: string; error?: string; errorDetail?: { message?: string } };
    try {
      msg = JSON.parse(line) as typeof msg;
    } catch {
      onLog?.(line);
      return;
    }
    if (msg.error) error ??= msg.errorDetail?.message ?? msg.error;
    if (msg.stream) for (const l of msg.stream.split("\n")) if (l) onLog?.(l);
  };
  for await (const chunk of body) for (const line of splitter.push(chunk as Buffer)) handle(line);
  for (const line of splitter.flush()) handle(line);
  return error;
}

/** Tar a directory (files, dirs, symlinks) for the build API. */
async function packDirectory(root: string): Promise<Pack> {
  const tar = pack();
  const entries = await readdir(root, { recursive: true, withFileTypes: true });

  void (async () => {
    try {
      for (const entry of entries) {
        const full = join(entry.parentPath, entry.name);
        const name = relative(root, full).split(sep).join("/");
        const st = await lstat(full);
        const header = { name, mode: st.mode & 0o7777, mtime: st.mtime };
        if (st.isDirectory()) {
          tar.entry({ ...header, type: "directory" });
        } else if (st.isSymbolicLink()) {
          tar.entry({ ...header, type: "symlink", linkname: await readlink(full) });
        } else if (st.isFile()) {
          await new Promise<void>((resolve, reject) => {
            const sink = tar.entry({ ...header, size: st.size }, (err) => (err ? reject(err) : resolve()));
            createReadStream(full).on("error", reject).pipe(sink);
          });
        }
      }
      tar.finalize();
    } catch (err) {
      tar.destroy(err as Error);
    }
  })();

  return tar;
}

async function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  const timer = new AbortController();
  try {
    return await Promise.race([
      promise,
      sleep(ms, undefined, { signal: timer.signal }).then(() => {
        throw new RuntimeError(408, `Timed out after ${ms} ms: ${what}`);
      }),
    ]);
  } finally {
    timer.abort();
  }
}

