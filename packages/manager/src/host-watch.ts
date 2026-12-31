import type { Config } from "./config.js";
import { hostLeadsElsewhere } from "./host-detect.js";

const INTERVAL_MS = 60_000;

/**
 * Notices that the network host has stopped leading to this machine: a changed
 * address, or an mDNS name lost to another machine. Without DNS entries of its
 * own, nothing else would tell the owner why nobody can connect.
 */
export class HostWatch {
  private problem: string | null = null;
  private timer: NodeJS.Timeout | undefined;

  constructor(
    private readonly host: string,
    private readonly look: (host: string) => Promise<string | null> = hostLeadsElsewhere,
    private readonly log: (line: string) => void = (l) => console.warn(`[host] ${l}`),
  ) {}

  start(): void {
    void this.check();
    this.timer = setInterval(() => void this.check(), INTERVAL_MS);
    this.timer.unref();
  }

  stop(): void {
    clearInterval(this.timer);
  }

  async check(): Promise<void> {
    const problem = await this.look(this.host);
    if (problem && problem !== this.problem) this.log(problem);
    this.problem = problem;
  }

  /** What the owner should know, for the manager's home page. */
  warning(): string | null {
    return this.problem && `${this.problem} Other devices may not be able to connect. Run scripts/install.sh --network auto to choose again.`;
  }
}

/** Only with a port per app: with names, the owner looks after the DNS entry. */
export function watchHost(config: Config): HostWatch | null {
  return config.appAddresses === "port" && config.networkHost ? new HostWatch(config.networkHost) : null;
}
