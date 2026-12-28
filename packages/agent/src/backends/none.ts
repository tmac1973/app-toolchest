import type { AgentConfig } from "../config.js";
import { JobFailed, type JobContext } from "../jobs.js";
import { setCurrent } from "./live-swap.js";
import type { BackendDriver } from "./types.js";

const NO_DATA = "this app has no backend, so it has no data";

/** For apps that are only a static site: no processes and no data, so going live is just the switch. */
export class NoBackend implements BackendDriver {
  constructor(private readonly config: Pick<AgentConfig, "liveDir">) {}

  processes() {
    return [];
  }

  async boot(): Promise<void> {}

  afterSync() {
    return Promise.resolve({});
  }

  ready() {
    return Promise.resolve(true);
  }

  restart(process: string): Promise<void> {
    return Promise.reject(new Error(`no process "${process}"`));
  }

  async packageRelease(): Promise<void> {}

  async dropRelease(): Promise<void> {}

  async activate(ctx: JobContext, commit: string): Promise<void> {
    ctx.checkpoint();
    await setCurrent(this.config.liveDir, commit);
  }

  backup(): Promise<string> {
    return Promise.reject(new JobFailed(NO_DATA));
  }

  listBackups() {
    return Promise.resolve([]);
  }

  restore(): Promise<void> {
    return Promise.reject(new JobFailed(NO_DATA));
  }

  copyLiveToPreview(): Promise<void> {
    return Promise.reject(new JobFailed(NO_DATA));
  }

  async shutdown(): Promise<void> {}
}
