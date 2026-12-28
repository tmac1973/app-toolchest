import { Hono, type Context } from "hono";
import type { UpgradeWebSocket, WSContext } from "hono/ws";
import { z } from "zod";
import { AppError, SHELL_OFF } from "../../apps/service.js";
import type { Terminal } from "../../apps/terminal.js";
import { audit } from "../../audit.js";
import type { Config } from "../../config.js";
import type { AppEnv } from "../context.js";

/** Origins the manager UI is served from. A WebSocket from anywhere else is refused. */
export function uiOrigins(config: Pick<Config, "publicUrl" | "lanHost" | "caddyPort">): string[] {
  const origins = [new URL(config.publicUrl).origin];
  if (config.lanHost) origins.push(new URL(`http://${config.lanHost}:${config.caddyPort}`).origin);
  return origins;
}

/** Text frames are control messages; binary frames are keystrokes. */
const Control = z.object({
  type: z.literal("resize"),
  cols: z.number().int().min(1).max(1000),
  rows: z.number().int().min(1).max(1000),
});

/**
 * `GET /apps/:app/terminal/ws`: a login shell in the app's container over a
 * WebSocket. Cookies ride along on WebSocket handshakes from any site, so the
 * Origin check is what stops another page from opening a shell (CSRF for
 * WebSockets). The session check runs first so strangers learn nothing.
 */
export function terminalWsRoutes(upgradeWebSocket: UpgradeWebSocket): Hono<AppEnv> {
  const routes = new Hono<AppEnv>();

  routes.get(
    "/apps/:app/terminal/ws",
    async (c, next) => {
      if (!c.var.session) return c.text("Log in first.", 401);
      const origin = c.req.header("origin");
      if (!origin || !uiOrigins(c.var.deps.config).includes(origin)) return c.text("Origin not allowed.", 403);
      if (!c.var.deps.config.allowExec) return c.text(SHELL_OFF, 403);
      const app = c.var.deps.apps.get(c.req.param("app"));
      if (!app) return c.text("No such app.", 404);
      if (app.status !== "running") return c.text(`App is ${app.status}.`, 409);
      if (c.req.header("upgrade")?.toLowerCase() !== "websocket") return c.text("Expected a WebSocket upgrade.", 426);
      return next();
    },
    upgradeWebSocket((raw) => {
      // The helper types its context without our env; the guard above ran on this same context.
      const c = raw as Context<AppEnv>;
      const { apps, db } = c.var.deps;
      const name = c.req.param("app") ?? "";
      const startedAt = Date.now();
      let term: Terminal | undefined;
      let ended = false;
      /**
       * Every resize and keystroke runs in order, after the shell is ready.
       * A resize is an API call, so without the queue the next command could
       * run before the new size applies.
       */
      let queue: Promise<Terminal | undefined> = Promise.resolve(undefined);
      const enqueue = (op: (t: Terminal) => Promise<void> | void) => {
        queue = queue.then(async (t) => {
          if (t && !ended) await op(t);
          return t;
        });
      };

      const end = (ws: WSContext | undefined, reason: string) => {
        if (ended) return;
        ended = true;
        audit(db, "admin", "terminal.close", name, { reason, seconds: Math.round((Date.now() - startedAt) / 1000) });
        void term?.close();
        if (ws && ws.readyState === 1) ws.close(1000, reason.slice(0, 120));
      };

      return {
        onOpen: (_evt, ws) => {
          audit(db, "admin", "terminal.open", name);
          queue = apps.openTerminal(name).then(
            (t) => {
              if (ended) {
                void t.close();
                return undefined;
              }
              term = t;
              t.stream.on("data", (chunk: Buffer) => {
                if (ws.readyState === 1) ws.send(new Uint8Array(chunk));
              });
              t.stream.on("error", () => end(ws, "stream error"));
              t.stream.on("close", () => end(ws, "shell exited"));
              return t;
            },
            (err: unknown) => {
              const msg = err instanceof AppError ? err.message : `could not start shell: ${(err as Error).message}`;
              ws.send(new TextEncoder().encode(`\r\n${msg}\r\n`));
              end(ws, "start failed");
              return undefined;
            },
          );
        },
        onMessage: (evt) => {
          const data: unknown = evt.data;
          if (typeof data === "string") {
            let parsed: unknown;
            try {
              parsed = JSON.parse(data);
            } catch {
              return;
            }
            const ctl = Control.safeParse(parsed);
            if (!ctl.success) return;
            const { cols, rows } = ctl.data;
            enqueue((t) => t.resize(cols, rows).catch(() => undefined));
            return;
          }
          const bytes = Buffer.from(data as ArrayBuffer);
          enqueue((t) => {
            t.stream.write(bytes);
          });
        },
        onClose: () => end(undefined, "client closed"),
        onError: () => end(undefined, "socket error"),
      };
    }),
  );

  return routes;
}
