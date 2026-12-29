import type { Duplex } from "node:stream";

/** Labels every managed container carries. */
export const MANAGED_LABEL = "io.toolchest.managed";
export const APP_LABEL = "io.toolchest.app";

export interface BindMount {
  hostPath: string;
  containerPath: string;
  readOnly?: boolean;
}

export interface PortBinding {
  /** Always a loopback address in this project. */
  hostIp: string;
  hostPort: number;
  containerPort: number;
}

export interface ContainerSpec {
  name: string;
  image: string;
  env?: Record<string, string>;
  binds?: BindMount[];
  ports?: PortBinding[];
  memoryMb?: number;
  cpus?: number;
  /** Extra labels. `io.toolchest.managed=true` is always added. */
  labels?: Record<string, string>;
  /** Replaces the image's entrypoint. */
  entrypoint?: string[];
  /** No network at all. */
  offline?: boolean;
  /** Override the image's command (the image entrypoint still applies). */
  command?: string[];
}

export interface BuildOptions {
  args?: Record<string, string>;
  /** Leave nothing behind but the image: no cached layers of earlier stages. */
  once?: boolean;
  signal?: AbortSignal;
}

export type ContainerState = "created" | "running" | "paused" | "restarting" | "stopped" | "exited" | "unknown";

export interface ContainerInfo {
  name: string;
  state: ContainerState;
  startedAt: Date | null;
  exitCode: number | null;
  ports: PortBinding[];
  labels: Record<string, string>;
}

export interface LogLine {
  stream: "stdout" | "stderr";
  text: string;
}

export interface LogOptions {
  /** Only lines after this time. */
  since?: Date;
  /** Only the last N lines (before following). */
  tail?: number;
  /** Keep streaming new lines until `signal` aborts or the container stops. */
  follow?: boolean;
  signal?: AbortSignal;
}

export interface ExecOptions {
  env?: Record<string, string>;
  cwd?: string;
  /** Written to the process's stdin, which is then closed. Ignored when `tty`. */
  stdin?: string | Buffer;
  /** Kill the wait (not the process) after this many ms. Default: no limit. */
  timeoutMs?: number;
}

export interface ExecResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export interface TtyExec {
  execId: string;
  /** Raw terminal bytes both ways. Ends when the process exits. */
  stream: Duplex;
  /** Resolves with the exit code once the process has exited. */
  exitCode(): Promise<number>;
}

/**
 * Everything the manager does to containers. Backends (Podman now, Docker
 * later) implement this; callers never see backend-specific details.
 */
export interface ContainerRuntime {
  /** Build `contextDir` (which must contain a `Containerfile`) and tag it. */
  buildImage(contextDir: string, tag: string, onLog?: (line: string) => void, opts?: BuildOptions): Promise<void>;
  /** Write an image to `file` as a docker-archive, which both Podman and Docker can load. */
  saveImage(ref: string, file: string, signal?: AbortSignal): Promise<void>;
  imageExists(ref: string): Promise<boolean>;
  pullImage(ref: string, onLog?: (line: string) => void): Promise<void>;
  /** Remove an image. No error if it does not exist. */
  removeImage(ref: string): Promise<void>;

  createContainer(spec: ContainerSpec): Promise<void>;
  start(name: string): Promise<void>;
  /** Stop with SIGTERM, then SIGKILL after `timeoutSec`. No error if already stopped. */
  stop(name: string, timeoutSec?: number): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  /** Force-remove, with its anonymous volumes. No error if it does not exist. */
  remove(name: string): Promise<void>;
  /** Returns null if the container does not exist. */
  inspect(name: string): Promise<ContainerInfo | null>;
  /** What `createContainer` would need to make this container again, or null if it does not exist. */
  spec(name: string): Promise<ContainerSpec | null>;
  /** Names of containers with all of the given labels. */
  list(labels?: Record<string, string>): Promise<string[]>;

  logs(name: string, opts?: LogOptions): AsyncIterable<LogLine>;

  exec(name: string, cmd: string[], opts?: ExecOptions): Promise<ExecResult>;
  execTty(name: string, cmd: string[], opts?: Omit<ExecOptions, "stdin">): Promise<TtyExec>;
  resizeExec(execId: string, cols: number, rows: number): Promise<void>;
}

export class RuntimeError extends Error {
  constructor(
    readonly status: number,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "RuntimeError";
  }
}
