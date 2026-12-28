/**
 * One in-process lock per name (an app, usually). JobService runs promote,
 * rollback, backup and restore under it: they all change live files or
 * PocketBase data, so they never overlap for one app.
 */
export class AppLocks {
  private readonly tails = new Map<string, Promise<unknown>>();

  /** Run `fn` after every earlier holder for `app` has finished. */
  run<T>(app: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.tails.get(app) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    const tail = next.catch(() => undefined);
    this.tails.set(app, tail);
    void tail.then(() => {
      if (this.tails.get(app) === tail) this.tails.delete(app);
    });
    return next;
  }

  /** True while something holds or waits for `app`'s lock. */
  busy(app: string): boolean {
    return this.tails.has(app);
  }
}
