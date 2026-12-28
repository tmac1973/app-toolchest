import { serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { Hono } from "hono";
import { db } from "./db.ts"; // Applies migrations before anything is served.

const app = new Hono();

// App Toolchest calls the app healthy when this answers. Keep it.
app.get("/api/health", (c) => c.json({ ok: true }));

const countClicks = db.prepare("SELECT count(*) AS count FROM clicks");
const addClick = db.prepare("INSERT INTO clicks DEFAULT VALUES");

app.get("/api/clicks", (c) => c.json(countClicks.get()));
app.post("/api/clicks", (c) => {
  addClick.run();
  return c.json(countClicks.get());
});

app.all("/api/*", (c) => c.json({ error: "not found" }, 404));

// Vite and Caddy serve the frontend on App Toolchest. Elsewhere this server can do it.
const root = process.env.PUBLIC_DIR;
if (root) {
  app.use("*", serveStatic({ root }));
  app.get("*", serveStatic({ root, path: "index.html" }));
}

const server = serve({
  fetch: app.fetch,
  hostname: process.env.HOST ?? "127.0.0.1",
  port: Number(process.env.PORT ?? 8090),
});

function stop(): void {
  // Finish requests that are being answered, but don't wait for long ones.
  setTimeout(() => process.exit(0), 2000).unref();
  server.close(() => process.exit(0));
}
process.once("SIGTERM", stop);
process.once("SIGINT", stop);
