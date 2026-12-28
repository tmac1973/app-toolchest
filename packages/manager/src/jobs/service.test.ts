import { beforeEach, describe, expect, it, vi } from "vitest";
import { AppLocks } from "../apps/locks.js";
import { openDb, type Db } from "../db/index.js";
import { jobs as jobsTable } from "../db/schema.js";
import { JobService, MAX_WAITING, type JobRequest } from "./service.js";
import { JobFailure } from "./types.js";

let db: Db;
let jobs: JobService;

const req = (type: JobRequest["type"], app = "demo"): JobRequest => ({ type, app, actor: "test" });
const gate = () => {
  let open!: () => void;
  const promise = new Promise<void>((r) => (open = r));
  return { promise, open };
};

beforeEach(() => {
  db = openDb(":memory:");
  jobs = new JobService({ db, locks: new AppLocks() });
});

describe("JobService", () => {
  it("stores step, result and times", async () => {
    const g = gate();
    const { id } = jobs.start(req("exec"), async (ctx) => {
      ctx.step("working");
      await g.promise;
      return { answer: 42 };
    });
    expect(jobs.get(id)).toMatchObject({ status: "running", step: "working", result: null });
    g.open();
    const done = await jobs.wait(id, 1000);
    expect(done).toMatchObject({ status: "succeeded", result: { answer: 42 }, error: null });
    expect(done?.finishedAt).toBeInstanceOf(Date);
  });

  it("wait returns the job as it is after the timeout, and never throws for a failed one", async () => {
    const g = gate();
    const slow = jobs.start(req("exec"), async () => (await g.promise, {}));
    expect((await jobs.wait(slow.id, 20))?.status).toBe("running");
    g.open();
    const failed = jobs.start(req("exec"), () =>
      Promise.reject(new JobFailure("no", { result: { failedAt: "build" }, logTail: "line" })),
    );
    expect(await jobs.wait(failed.id, 1000)).toMatchObject({
      status: "failed",
      error: "no",
      result: { failedAt: "build" },
      logTail: "line",
    });
    expect(await jobs.wait("unknown", 10)).toBeNull();
  });

  it("marks unexpected errors as internal", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const { id } = jobs.start(req("exec"), () => Promise.reject(new TypeError("x is undefined")));
    expect((await jobs.wait(id, 1000))?.error).toBe("Internal error: x is undefined");
    log.mockRestore();
  });

  it("runs exclusive jobs of one app in turn, others at once", async () => {
    const g = gate();
    const first = jobs.start(req("promote"), async () => (await g.promise, {}));
    const second = jobs.start(req("backup"), () => Promise.resolve({}));
    const elsewhere = jobs.start(req("backup", "other"), () => Promise.resolve({}));
    const exec = jobs.start(req("exec"), () => Promise.resolve({}));
    expect((await jobs.wait(elsewhere.id, 1000))?.status).toBe("succeeded");
    expect((await jobs.wait(exec.id, 1000))?.status).toBe("succeeded");
    expect(jobs.active("demo").map((j) => [j.id, j.status])).toEqual([
      [first.id, "running"],
      [second.id, "queued"],
    ]);
    g.open();
    expect((await jobs.wait(second.id, 1000))?.status).toBe("succeeded");
  });

  it("cancels a waiting job without running it, and a running one through its signal", async () => {
    let ran = false;
    const running = jobs.start(
      req("promote"),
      (ctx) => new Promise((_, reject) => ctx.signal.addEventListener("abort", () => reject(new JobFailure("stopped")))),
    );
    const waiting = jobs.start(req("backup"), () => ((ran = true), Promise.resolve({})));
    await vi.waitFor(() => expect(jobs.get(running.id)?.status).toBe("running"));
    expect(jobs.cancel(waiting.id)?.status).toBe("cancelled");
    expect(jobs.get(running.id)?.cancelRequested).toBe(false);
    expect(jobs.cancel(running.id)).toMatchObject({ status: "running", cancelRequested: true });
    expect(await jobs.wait(running.id, 1000)).toMatchObject({ status: "cancelled", cancelRequested: false, error: "stopped" });
    // The next job gets its turn, and the cancelled one never ran.
    const next = jobs.start(req("backup"), () => Promise.resolve({}));
    expect((await jobs.wait(next.id, 1000))?.status).toBe("succeeded");
    expect(ran).toBe(false);
    expect(jobs.cancel(next.id)?.status).toBe("succeeded");
  });

  it("does not signal a running job of a type that cannot stop", async () => {
    const g = gate();
    const { id } = jobs.start(req("restore"), async (ctx) => {
      await g.promise;
      return { aborted: ctx.signal.aborted };
    });
    await vi.waitFor(() => expect(jobs.get(id)?.status).toBe("running"));
    expect(jobs.cancel(id)?.status).toBe("running");
    g.open();
    expect(await jobs.wait(id, 1000)).toMatchObject({ status: "succeeded", result: { aborted: false } });
  });

  it("limits how many jobs wait per app", async () => {
    const g = gate();
    const first = jobs.start(req("promote"), async () => (await g.promise, {}));
    await vi.waitFor(() => expect(jobs.get(first.id)?.status).toBe("running"));
    for (let i = 0; i < MAX_WAITING; i++) jobs.start(req("backup"), () => Promise.resolve({}));
    expect(() => jobs.start(req("backup"), () => Promise.resolve({}))).toThrow(/already waiting/);
    expect(jobs.start(req("backup", "other"), () => Promise.resolve({})).id).toBeTruthy();
    g.open();
  });

  it("recover ends unfinished jobs of every type and drops history after 30 days", () => {
    const day = 24 * 60 * 60 * 1000;
    const now = Date.now();
    const row = (id: string, over: Partial<typeof jobsTable.$inferInsert>) =>
      db.insert(jobsTable).values({ id, type: "promote", appName: "demo", actor: "t", status: "running", ...over }).run();
    row("a", {});
    row("b", { type: "create", status: "queued" });
    row("c", { type: "exec" });
    row("old", { status: "succeeded", finishedAt: new Date(now - 31 * day) });
    row("recent", { status: "succeeded", finishedAt: new Date(now - 29 * day) });
    jobs.recover(now);
    for (const id of ["a", "b", "c"]) {
      expect(jobs.get(id)).toMatchObject({ status: "failed", error: "The manager restarted during this job." });
    }
    expect(jobs.get("old")).toBeNull();
    expect(jobs.get("recent")?.status).toBe("succeeded");
  });
});
