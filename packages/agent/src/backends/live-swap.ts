import { existsSync } from "node:fs";
import { mkdir, readdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import type { ActivateMode } from "@toolchest/shared/agent-api";
import { readText, swapSymlink, symlinkTargetName, writeAtomic } from "../files.js";
import { JobFailed, type JobContext } from "../jobs.js";
import { runCommand } from "../run.js";

/** Exists while live data may be ahead of the live release. */
const MARKER = ".activating";
const COPY = "data-rollback";

interface Marker {
  from: string | null;
  to: string | null;
}

async function readMarker(liveDir: string): Promise<Marker | null> {
  const text = await readText(join(liveDir, MARKER));
  return text === null ? null : (JSON.parse(text) as Marker);
}

/**
 * The commit live serves. While a promote is unfinished that is the old one,
 * whatever `current` says: a restart would go back to it.
 */
export async function servedCommit(liveDir: string): Promise<string | null> {
  const marker = await readMarker(liveDir);
  return marker ? marker.from : symlinkTargetName(join(liveDir, "current"));
}

/** Point `live/current` at a release, or at nothing. */
export async function setCurrent(liveDir: string, commit: string | null): Promise<void> {
  const link = join(liveDir, "current");
  if (commit === null) await rm(link, { force: true });
  else await swapSymlink(link, join("releases", commit));
}

export interface LiveSwapOptions {
  liveDir: string;
  dataDir: string;
  /** Entries of `dataDir` that are neither copied nor replaced. */
  keep: string[];
  stop(): Promise<void>;
  /** Start the live server on a release's code (null: none promoted yet) and wait until it is healthy. */
  start(commit: string | null, ctx: JobContext | null): Promise<void>;
}

/**
 * Switches live to another release together with the server that runs its
 * code. A promote may change data, so the data is copied first; if anything
 * goes wrong before the switch is complete, data, server and site all go back.
 */
export class LiveSwap {
  private readonly marker: string;
  private readonly copy: string;

  constructor(private readonly o: LiveSwapOptions) {
    this.marker = join(o.liveDir, MARKER);
    this.copy = join(o.liveDir, COPY);
  }

  /**
   * Undo a promote that was cut short. The live server must be stopped. Can be
   * repeated from the start at any point: the copy is only read, and removed last.
   */
  async recover(): Promise<boolean> {
    const marker = await readMarker(this.o.liveDir);
    if (marker) {
      if (!existsSync(this.copy)) throw new Error(`the copy of the live data is missing (${this.copy})`);
      await clearDir(this.o.dataDir, this.o.keep);
      await copyEntries(this.copy, this.o.dataDir, []);
      await setCurrent(this.o.liveDir, marker.from);
      await rm(this.marker);
    }
    await rm(this.copy, { recursive: true, force: true });
    return marker !== null;
  }

  /**
   * `promote` copies the data and puts it back on failure. `rollback` leaves
   * data alone. Either way a failed or cancelled job ends only when the old
   * release runs again.
   */
  async activate(ctx: JobContext, to: string, mode: ActivateMode): Promise<void> {
    await this.change(ctx, await servedCommit(this.o.liveDir), to, mode === "promote", () => Promise.resolve());
  }

  /** Stop live, let `replace` change its data, and start the same release on it. Undone like a promote. */
  async replaceData(ctx: JobContext, replace: () => Promise<void>): Promise<void> {
    const commit = await servedCommit(this.o.liveDir);
    await this.change(ctx, commit, commit, true, replace);
  }

  private async change(ctx: JobContext, from: string | null, to: string | null, copyFirst: boolean, prepare: () => Promise<void>): Promise<void> {
    ctx.checkpoint();
    try {
      await this.o.stop();
      // Also clears what an earlier attempt could not.
      await this.recover();
      if (copyFirst) {
        ctx.log("copying live data");
        await copyEntries(this.o.dataDir, this.copy, this.o.keep);
        ctx.checkpoint();
        await writeAtomic(this.marker, JSON.stringify({ from, to } satisfies Marker));
      }
      await prepare();
      await this.o.start(to, ctx);
      ctx.checkpoint();
      await setCurrent(this.o.liveDir, to);
      await rm(this.marker, { force: true });
    } catch (err) {
      ctx.log(`${(err as Error).message}; going back to ${from ?? "the state before the first promote"}`, "stderr");
      try {
        await this.o.stop();
        await this.recover();
        await this.o.start(from, null);
      } catch (undo) {
        throw new JobFailed(`${(err as Error).message}. Going back failed too: ${(undo as Error).message}`);
      }
      throw err;
    }
    await rm(this.copy, { recursive: true, force: true }).catch((err: Error) => {
      ctx.log(`could not remove ${this.copy}; the next promote will: ${err.message}`, "stderr");
    });
  }
}

/** Remove everything in `dir` except `keep`. */
export async function clearDir(dir: string, keep: string[]): Promise<void> {
  for (const name of await readdir(dir)) {
    if (!keep.includes(name)) await rm(join(dir, name), { recursive: true, force: true });
  }
}

/** Move everything in `from` into `to`; both must be on one mount. */
export async function moveEntries(from: string, to: string): Promise<void> {
  for (const name of await readdir(from)) await rename(join(from, name), join(to, name));
}

/** Copy everything in `from` except `skip` into `to`, sharing blocks where the file system can. */
export async function copyEntries(from: string, to: string, skip: string[]): Promise<void> {
  await mkdir(to, { recursive: true });
  const entries = (await readdir(from)).filter((n) => !skip.includes(n)).map((n) => join(from, n));
  if (entries.length === 0) return;
  const errors: string[] = [];
  const { exitCode } = await runCommand(["cp", "-a", "--reflink=auto", "-t", to, "--", ...entries], {
    cwd: "/",
    onLine: (_stream, line) => errors.push(line),
  });
  if (exitCode !== 0) throw new Error(`copying ${from} failed: ${errors.join("; ")}`);
}
