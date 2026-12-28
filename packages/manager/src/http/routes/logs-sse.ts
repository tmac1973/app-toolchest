import { agentApi } from "@toolchest/shared";
import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import { LogsPanel } from "../../ui/pages/app-detail.js";
import type { AppEnv, Deps } from "../context.js";
import { requireAdmin } from "../middleware/require-admin.js";

/** A well-formed source name, else `all`. */
export function parseLogFilter(raw: string | undefined): string {
  return agentApi.LogSource.catch("all").parse(raw);
}

/** What the source filter offers: the processes the app has now, or those of its template if the agent does not answer. */
export async function logSources({ apps, templates }: Deps, name: string): Promise<string[]> {
  let processes: string[];
  try {
    processes = (await apps.agent(name).status()).processes.map((p) => p.name);
  } catch {
    processes = templates.list().find((t) => t.id === apps.get(name)?.template)?.processes ?? [];
  }
  return ["all", ...processes, ...agentApi.agentLogSources];
}

const POLL_MS = 1000;
const ERROR_POLL_MS = 3000;
const PING_MS = 15_000;
const FIRST_TAIL = 200;
const POLL_TAIL = 1000;

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);
}

/** One log line as the HTML the htmx SSE extension appends to the panel. */
export function logLineHtml(line: agentApi.LogLine): string {
  const time = new Date(line.ts).toISOString().slice(11, 23);
  const cls = line.stream === "stderr" ? "log-line log-stderr" : "log-line";
  return `<div class="${cls}"><span class="log-meta">${time} ${line.source}</span> ${escapeHtml(line.text)}</div>`;
}

function noteHtml(text: string): string {
  return `<div class="log-line log-note">${escapeHtml(text)}</div>`;
}

/**
 * Tracks what was already sent. The agent filters with `ts > since`, and
 * several lines can share a millisecond, so ask from one ms earlier and skip
 * the lines at the last timestamp that were already sent.
 */
export class LogCursor {
  private lastTs: number | undefined;
  private sentAtLast = 0;

  get since(): number | undefined {
    return this.lastTs === undefined ? undefined : this.lastTs - 1;
  }

  /** The lines from a poll that were not sent before. Lines must be oldest first. */
  fresh(lines: agentApi.LogLine[]): agentApi.LogLine[] {
    const last = this.lastTs;
    let skip = last === undefined ? 0 : this.sentAtLast;
    const out = lines.filter((l) => {
      if (last !== undefined && l.ts < last) return false;
      if (last !== undefined && l.ts === last && skip > 0) {
        skip--;
        return false;
      }
      return true;
    });
    for (const l of out) {
      if (l.ts === this.lastTs) this.sentAtLast++;
      else if (this.lastTs === undefined || l.ts > this.lastTs) {
        this.lastTs = l.ts;
        this.sentAtLast = 1;
      }
    }
    return out;
  }
}

export const logsSseRoutes = new Hono<AppEnv>();
logsSseRoutes.use("/apps/:app/logs/*", requireAdmin);

/** The logs panel for one source; the source filter swaps it in. */
logsSseRoutes.get("/apps/:app/logs/panel", async (c) => {
  const name = c.req.param("app");
  if (!c.var.deps.apps.get(name)) return c.text("No such app.", 404);
  return c.html(LogsPanel({ app: name, sources: await logSources(c.var.deps, name), source: parseLogFilter(c.req.query("source")) }));
});

/**
 * `GET /apps/:app/logs/stream?source=`: Server-Sent Events. Sends the last
 * lines, then polls the agent every second and pushes what is new as a `lines`
 * event of ready-to-append HTML.
 */
logsSseRoutes.get("/apps/:app/logs/stream", (c) => {
  const { apps } = c.var.deps;
  const name = c.req.param("app");
  if (!apps.get(name)) return c.text("No such app.", 404);
  const source = parseLogFilter(c.req.query("source"));

  return streamSSE(c, async (stream) => {
    let open = true;
    stream.onAbort(() => {
      open = false;
    });
    const cursor = new LogCursor();
    let failing = false;
    let lastWrite = Date.now();

    while (open) {
      let wait = POLL_MS;
      try {
        if (apps.get(name)?.status !== "running") throw new Error("the app is not running");
        const since = cursor.since;
        const { lines } = await apps
          .agent(name)
          .logs({ source, tail: since === undefined ? FIRST_TAIL : POLL_TAIL, ...(since === undefined ? {} : { since }) });
        const fresh = cursor.fresh(lines);
        if (failing) {
          failing = false;
          await stream.writeSSE({ event: "lines", data: noteHtml("[manager] reconnected to the app") });
          lastWrite = Date.now();
        }
        if (fresh.length) {
          await stream.writeSSE({ event: "lines", data: fresh.map(logLineHtml).join("") });
          lastWrite = Date.now();
        }
      } catch (err) {
        wait = ERROR_POLL_MS;
        if (!failing) {
          failing = true;
          await stream.writeSSE({
            event: "lines",
            data: noteHtml(`[manager] cannot read logs: ${(err as Error).message}. Retrying…`),
          });
          lastWrite = Date.now();
        }
      }
      if (Date.now() - lastWrite > PING_MS) {
        // A comment line keeps proxies from closing an idle stream.
        await stream.write(": ping\n\n");
        lastWrite = Date.now();
      }
      await stream.sleep(wait);
    }
  });
});
