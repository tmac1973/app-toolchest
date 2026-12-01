import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { Hono } from "hono";
import type { AppEnv } from "../context.js";

/** `packages/manager/static`, the same relative path from `src/http/routes` and `dist/http/routes`. */
const STATIC_DIR = new URL("../../../static/", import.meta.url);

/** Only these files are served. No directory listing, no path input reaches the filesystem. */
const JS = "text/javascript; charset=utf-8";
const CSS = "text/css; charset=utf-8";
const FILES = {
  "htmx.min.js": JS,
  "htmx-ext-sse.js": JS,
  "ui.js": JS,
  "terminal.js": JS,
  "app.css": CSS,
  "xterm/xterm.js": JS,
  "xterm/addon-fit.js": JS,
  "xterm/xterm.css": CSS,
} as const satisfies Record<string, string>;

export type AssetName = keyof typeof FILES;

function isAsset(name: string): name is AssetName {
  return Object.hasOwn(FILES, name);
}

const cache = new Map<string, Buffer>();
const versions = new Map<string, string>();

/**
 * URL for a static file with a content hash, so a changed file gets a new URL
 * and browsers never keep a stale copy across upgrades.
 */
export function assetUrl(file: AssetName): string {
  let v = versions.get(file);
  if (!v) {
    v = createHash("sha256").update(readFileSync(fileURLToPath(new URL(file, STATIC_DIR)))).digest("hex").slice(0, 12);
    versions.set(file, v);
  }
  return `/static/${file}?v=${v}`;
}

export const staticRoutes = new Hono<AppEnv>();

staticRoutes.get("/static/*", async (c) => {
  const file = c.req.path.slice("/static/".length);
  if (!isAsset(file)) return c.notFound();
  const type = FILES[file];
  let body = cache.get(file);
  if (!body) {
    body = await readFile(fileURLToPath(new URL(file, STATIC_DIR)));
    cache.set(file, body);
  }
  return c.body(new Uint8Array(body), 200, {
    "content-type": type,
    // Pages link with ?v=<content hash>, so a cached copy is never stale.
    "cache-control": c.req.query("v") ? "public, max-age=31536000, immutable" : "no-cache",
  });
});
