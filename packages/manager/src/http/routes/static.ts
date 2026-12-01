import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { Hono } from "hono";
import type { AppEnv } from "../context.js";

/** `packages/manager/static`, the same relative path from `src/http/routes` and `dist/http/routes`. */
const STATIC_DIR = new URL("../../../static/", import.meta.url);

/** Only these files are served. No directory listing, no path input reaches the filesystem. */
const FILES: Record<string, string> = {
  "htmx.min.js": "text/javascript; charset=utf-8",
  "app.css": "text/css; charset=utf-8",
};

const cache = new Map<string, Buffer>();

export const staticRoutes = new Hono<AppEnv>();

staticRoutes.get("/static/:file", async (c) => {
  const file = c.req.param("file");
  const type = FILES[file];
  if (!type) return c.notFound();
  let body = cache.get(file);
  if (!body) {
    body = await readFile(fileURLToPath(new URL(file, STATIC_DIR)));
    cache.set(file, body);
  }
  return c.body(new Uint8Array(body), 200, {
    "content-type": type,
    "cache-control": "public, max-age=3600",
  });
});
