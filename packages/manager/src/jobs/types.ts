/** What a job body gets: where to report progress, and whether to stop. */
export interface JobContext {
  /** Name the step that starts now; clients see it while they poll. */
  step(name: string): void;
  /** Store data in the job row now, for recovery if the manager dies. The final result replaces it. */
  note(data: Record<string, unknown>): void;
  /** Aborted when somebody cancels the job. */
  readonly signal: AbortSignal;
}

/** For running a job body outside a job (tests, scripts). */
export const NO_JOB: JobContext = { step: () => {}, note: () => {}, signal: new AbortController().signal };

/** An expected failure of a job, with whatever helps the client act on it. */
export class JobFailure extends Error {
  readonly result: Record<string, unknown> | null;
  readonly logTail: string | null;

  constructor(message: string, detail: { result?: Record<string, unknown>; logTail?: string | null } = {}) {
    super(message);
    this.name = "JobFailure";
    this.result = detail.result ?? null;
    this.logTail = detail.logTail ?? null;
  }
}

/** Resolves (never rejects) when `signal` aborts. Call `dispose` when it no longer matters. */
export function aborted(signal: AbortSignal): { promise: Promise<void>; dispose: () => void } {
  let onAbort = () => {};
  const promise = new Promise<void>((resolve) => {
    onAbort = () => resolve();
    if (signal.aborted) resolve();
    else signal.addEventListener("abort", onAbort, { once: true });
  });
  return { promise, dispose: () => signal.removeEventListener("abort", onAbort) };
}
