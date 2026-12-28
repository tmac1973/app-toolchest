/**
 * A template's `template.json`. The manager reads it from `templates/`, and
 * every image carries a copy that tells the agent which backend to run.
 */
import { z } from "zod";
import { ProcessName } from "./agent-api.js";

/** What stores an app's data. The agent has one driver for each. */
export const Backend = z.enum(["pocketbase", "sqlite", "none"]);
export type Backend = z.infer<typeof Backend>;

const port = z.number().int().min(1).max(65535);
const containerPath = z.string().regex(/^\/[^\0]*$/, "must be an absolute path");

/** Directories an app can have on the host, and where the image expects them. */
export const Mounts = z.strictObject({
  src: containerPath,
  live: containerPath,
  build: containerPath,
  /** PocketBase's live data; `pb_data_preview` is the preview's. */
  pb_data: containerPath.optional(),
  pb_data_preview: containerPath.optional(),
  /** The same two for the `sqlite` backend. */
  data: containerPath.optional(),
  data_preview: containerPath.optional(),
});
export type MountName = keyof z.infer<typeof Mounts>;

/** The data mounts of each backend: live first, then preview. */
const DATA_MOUNTS: Record<Backend, MountName[]> = {
  pocketbase: ["pb_data", "pb_data_preview"],
  sqlite: ["data", "data_preview"],
  none: [],
};

/** A path inside the app's repository. */
const repoPath = z.string().regex(/^(?!\/)(?!.*(^|\/)\.\.(\/|$)).+$/, "must be a relative path without ..");

/** Every template has these; the agent runs them itself. */
const COMMON_PROCESSES = ["vite", "caddy"];

export const TemplateManifest = z
  .object({
    id: z.string().regex(/^[a-z0-9-]+$/),
    version: z.string().regex(/^\d+\.\d+\.\d+$/),
    title: z.string().min(1),
    description: z.string(),
    /** One sentence for coding agents: what an app is built with. */
    stack: z.string().min(1),
    backend: Backend,
    /** The names of all supervised processes, as the agent reports them. */
    processes: z.array(ProcessName).min(1),
    image: z.string().min(1),
    ports: z.object({ preview: port, live: port, agent: port }),
    mounts: Mounts,
    /** What a repository must have to run here. The agent checks it at every sync. */
    contract: z.strictObject({
      files: z.array(repoPath),
      /** In package.json. */
      scripts: z.array(z.string().min(1)),
    }),
    resources: z.object({ memoryMb: z.number().int().min(128), cpus: z.number().positive() }),
  })
  .superRefine((t, ctx) => {
    const issue = (path: string, message: string) => ctx.addIssue({ code: "custom", path: [path], message });
    if (new Set(t.processes).size !== t.processes.length) issue("processes", "names must be unique");
    for (const p of COMMON_PROCESSES) if (!t.processes.includes(p)) issue("processes", `must include "${p}"`);
    if (!t.contract.files.includes("package.json")) issue("contract", 'files must include "package.json"');
    for (const s of ["dev", "build"]) if (!t.contract.scripts.includes(s)) issue("contract", `scripts must include "${s}"`);
    for (const [backend, mounts] of Object.entries(DATA_MOUNTS)) {
      for (const mount of mounts) {
        if ((t.backend === backend) !== (t.mounts[mount] !== undefined)) {
          issue("mounts", `${mount} goes with backend "${backend}", and only with it`);
        }
      }
    }
  });
export type TemplateManifest = z.infer<typeof TemplateManifest>;
