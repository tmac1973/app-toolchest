import { createServer, type Server } from "node:http";
import { getRequestListener } from "@hono/node-server";
import { createNodeWebSocket } from "@hono/node-ws";
import { Hono } from "hono";
import { secureHeaders } from "hono/secure-headers";
import { listenAddress } from "../config.js";
import { gitHttpRoutes } from "../git/http-backend.js";
import { mcpRoutes } from "../mcp/server.js";
import { createOAuthApp, isOAuthPath } from "../oauth/mount.js";
import type { AppEnv, Deps } from "./context.js";
import { csrfMiddleware, sessionMiddleware } from "./middleware/session.js";
import { appRoutes } from "./routes/apps.js";
import { exportRoutes } from "./routes/exports.js";
import { certificateRoutes } from "./routes/certificate.js";
import { connectionRoutes } from "./routes/connections.js";
import { consentRoutes } from "./routes/consent.js";
import { infoRoutes } from "./routes/info.js";
import { loginRoutes } from "./routes/login.js";
import { logsSseRoutes } from "./routes/logs-sse.js";
import { setupRoutes } from "./routes/setup.js";
import { staticRoutes } from "./routes/static.js";
import { terminalWsRoutes } from "./routes/terminal-ws.js";

type InjectWebSocket = ReturnType<typeof createNodeWebSocket>["injectWebSocket"];
/** WebSocket upgrade hooks per app, attached to the Node server in `startServer`. */
const wsInjectors = new WeakMap<Hono<AppEnv>, InjectWebSocket>();

const CSP = {
  defaultSrc: ["'self'"],
  scriptSrc: ["'self'"],
  styleSrc: ["'self'"],
  imgSrc: ["'self'", "data:"],
  frameAncestors: ["'none'"],
  formAction: ["'self'"],
};
/**
 * No HSTS: browsers apply it to every port of the host. It would break the HTTP
 * port that hands out our certificate, and any other program on this machine
 * whose certificate the browser doesn't trust.
 */
const strictTransportSecurity = false;
const strictHeaders = secureHeaders({ strictTransportSecurity, contentSecurityPolicy: CSP });
/** xterm.js sizes its DOM renderer with injected <style> elements, so the terminal page allows inline styles. */
const terminalHeaders = secureHeaders({
  strictTransportSecurity,
  contentSecurityPolicy: { ...CSP, styleSrc: ["'self'", "'unsafe-inline'"] },
});
const TERMINAL_PAGE = /^\/apps\/[^/]+\/terminal$/;

/** Build the Hono app. Separate from `startServer` so tests can call `app.request()`. */
export function createApp(deps: Deps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  app.use(async (c, next) => {
    c.set("deps", deps);
    await next();
  });
  app.use((c, next) => (TERMINAL_PAGE.test(c.req.path) ? terminalHeaders(c, next) : strictHeaders(c, next)));
  const ws = createNodeWebSocket({ app });
  wsInjectors.set(app, (server) => ws.injectWebSocket(server));

  app.get("/healthz", (c) => c.text("ok"));
  app.route("/", staticRoutes);
  // Git uses token auth, not cookies: mount it before the session and CSRF middleware.
  app.route("/", gitHttpRoutes({ repos: deps.repos, onPush: deps.pushes.onPush }));
  // MCP uses bearer tokens, not cookies: also ahead of the session and CSRF middleware.
  app.route("/", mcpRoutes(deps));
  // Public on purpose: clients use it to recognise the server before they sign in.
  app.route("/", infoRoutes);
  // Public as well: people need the certificate before they can trust the server.
  app.route("/", certificateRoutes);

  app.use(sessionMiddleware, csrfMiddleware);
  app.route("/", setupRoutes);
  app.route("/", loginRoutes);
  app.route("/", consentRoutes);
  app.route("/", connectionRoutes);
  // Ahead of appRoutes: its requireAdmin on /apps/* redirects, but a WebSocket needs a plain 401.
  app.route("/", terminalWsRoutes(ws.upgradeWebSocket));
  app.route("/", logsSseRoutes);

  app.route("/", exportRoutes);
  app.route("/", appRoutes);

  app.onError((err, c) => {
    console.error(`[manager] ${c.req.method} ${c.req.path} failed:`, err);
    return c.text("Internal server error", 500);
  });

  return app;
}

/**
 * Start listening. Returns the raw Node server; phase 09 puts a dispatcher in
 * front of the Hono listener to route OAuth paths.
 */
export async function startServer(app: Hono<AppEnv>, deps: Deps): Promise<Server> {
  const listener = getRequestListener(app.fetch);
  // The MCP SDK's OAuth endpoints are Express; everything else is Hono.
  const oauthApp = createOAuthApp(deps.oauth, deps.config);
  const server = createServer((req, res) => {
    const path = (req.url ?? "/").split("?")[0] ?? "/";
    if (isOAuthPath(path)) oauthApp(req, res);
    // The Hono listener handles its own errors; it never rejects.
    else void listener(req, res);
  });
  wsInjectors.get(app)?.(server);
  const { hostname, port } = listenAddress(deps.config);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, hostname, () => {
      server.off("error", reject);
      resolve();
    });
  });
  return server;
}
