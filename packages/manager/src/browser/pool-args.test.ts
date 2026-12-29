import type { Browser, BrowserContext } from "playwright";
import { describe, expect, it, vi } from "vitest";
import { BrowserPool } from "./pool.js";

function fakeBrowser() {
  const context = { close: () => Promise.resolve() } as unknown as BrowserContext;
  const close = vi.fn(() => Promise.resolve());
  return { close, browser: { newContext: () => Promise.resolve(context), on: () => {}, close } as unknown as Browser };
}

describe("BrowserPool with changing flags", () => {
  it("starts a new browser when the flags change, and closes the old one after its last page", async () => {
    let args = ["--a"];
    const started: { args: string[]; close: ReturnType<typeof vi.fn> }[] = [];
    const pool = new BrowserPool({
      args: () => Promise.resolve(args),
      launch: (a) => {
        const { browser, close } = fakeBrowser();
        started.push({ args: a, close });
        return Promise.resolve(browser);
      },
    });
    await pool.withContext({}, () => Promise.resolve());
    let finish!: () => void;
    let opened!: () => void;
    const open = new Promise<void>((r) => (opened = r));
    const slow = pool.withContext({}, () => (opened(), new Promise<void>((r) => (finish = r))));
    await open;
    expect(started).toHaveLength(1);

    args = ["--b"];
    await pool.withContext({}, () => Promise.resolve());
    expect(started.map((s) => s.args)).toEqual([["--a"], ["--b"]]);
    expect(started[0]!.close).not.toHaveBeenCalled();
    finish();
    await slow;
    expect(started[0]!.close).toHaveBeenCalledOnce();
    expect(started[1]!.close).not.toHaveBeenCalled();

    // Idle when they change: closed at once.
    args = ["--c"];
    await pool.withContext({}, () => Promise.resolve());
    expect(started[1]!.close).toHaveBeenCalledOnce();
    await pool.close();
    expect(started[2]!.close).toHaveBeenCalledOnce();
  });
});
