import { X509Certificate } from "node:crypto";
import type { Config } from "../config.js";
import { certificateFiles, checkCertificateFiles, type CertificateFiles } from "./files.js";
import { servedCertificate } from "./served.js";

const INTERVAL_MS = 60_000;
const WARN_DAYS = 14;
const DAY_MS = 86_400_000;

interface InUse {
  fingerprint: string;
  expires: Date;
}

export interface WatchOptions {
  files: CertificateFiles;
  /** The certificate Caddy uses now. Rejects while Caddy can't be reached. */
  inUse: () => Promise<InUse>;
  /** Make Caddy read the files again. It keeps the old ones if it can't use the new. */
  reload: () => Promise<void>;
  now?: () => Date;
  log?: (line: string) => void;
}

/**
 * Has Caddy pick up a supplied certificate when its files change, as they do
 * when a certificate is renewed. Files that would not work are left alone, so
 * the old certificate stays in use, and `warning()` says why.
 */
export class CertificateWatch {
  /** Contents of the files Caddy has read. */
  private loaded: string | null = null;
  private current: InUse | null = null;
  private problem: string | null = null;
  private timer: NodeJS.Timeout | undefined;
  private running: Promise<void> | null = null;

  constructor(private readonly o: WatchOptions) {}

  start(): void {
    void this.check();
    this.timer = setInterval(() => void this.check(), INTERVAL_MS);
    this.timer.unref();
  }

  stop(): void {
    clearInterval(this.timer);
  }

  /** Look at the files now. Never rejects; joins a check that is under way. */
  check(): Promise<void> {
    this.running ??= this.look()
      .then(
        () => this.report(null),
        (err: unknown) => this.report((err as Error).message),
      )
      .finally(() => (this.running = null));
    return this.running;
  }

  /** What the owner should know, for the manager's home page. */
  warning(): string | null {
    const expires = this.current?.expires;
    const left = expires ? expires.getTime() - this.now().getTime() : Infinity;
    const date = expires?.toISOString().slice(0, 10);
    const state =
      left <= 0
        ? `The certificate in use expired on ${date}.`
        : left <= WARN_DAYS * DAY_MS
          ? `The certificate in use expires on ${date}. Put a new one in ${this.o.files.certFile}.`
          : null;
    return [this.problem, state].filter(Boolean).join(" ") || null;
  }

  private now(): Date {
    return this.o.now?.() ?? new Date();
  }

  private async look(): Promise<void> {
    // Unknown while Caddy is down. It reads the files itself when it starts.
    this.current = await this.o.inUse().catch(() => this.current);
    const files = checkCertificateFiles(this.o.files, this.now());
    if (files.contents === this.loaded) return;
    // After a start of the manager: Caddy has most likely read them already.
    if (this.loaded !== null || this.current?.fingerprint !== files.fingerprint) {
      await this.o.reload();
      this.current = await this.o.inUse();
      if (this.current.fingerprint !== files.fingerprint) throw new Error("Caddy did not take the new certificate.");
      this.log(`loaded the certificate that is valid until ${files.expires.toISOString()}`);
    }
    this.loaded = files.contents;
  }

  /** Log a problem once, not every minute. */
  private report(problem: string | null): void {
    if (problem && problem !== this.problem) this.log(`the certificate files are not in use: ${problem}`);
    this.problem = problem;
  }

  private log(line: string): void {
    (this.o.log ?? ((l) => console.info(`[certificate] ${l}`)))(line);
  }
}

/** The watch for this config, or null if there are no supplied files. */
export function watchCertificate(config: Config, caddy: { reload(): Promise<void> }): CertificateWatch | null {
  const files = certificateFiles(config);
  if (!files) return null;
  return new CertificateWatch({
    files,
    reload: () => caddy.reload(),
    inUse: async () => {
      const cert = new X509Certificate((await servedCertificate(config)).raw);
      return { fingerprint: cert.fingerprint256, expires: cert.validToDate };
    },
  });
}
