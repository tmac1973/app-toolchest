import { createReadStream } from "node:fs";
import { Readable } from "node:stream";
import { Hono } from "hono";
import { audit } from "../../audit.js";
import type { AppEnv } from "../context.js";
import { requireAdmin } from "../middleware/require-admin.js";

/** Download of an exported bundle. Exports are made by a job (`routes/apps.tsx`). */
export const exportRoutes = new Hono<AppEnv>();

exportRoutes.get("/apps/:name/exports/:file", requireAdmin, (c) => {
  const { db, exports } = c.var.deps;
  const { name, file } = c.req.param();
  // Compared with what is there, so the URL never becomes a path.
  const latest = c.var.deps.apps.get(name) ? exports.latest(name) : null;
  if (latest?.file !== file) return c.text("This export is gone. Export the app again.", 404);
  audit(db, "admin", "app.export_download", name, { file });
  c.header("Content-Type", "application/gzip");
  c.header("Content-Length", String(latest.size));
  c.header("Content-Disposition", `attachment; filename="${file}"`);
  c.header("Cache-Control", "no-store");
  return c.body(Readable.toWeb(createReadStream(exports.path(name, file))) as ReadableStream);
});
