import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import type { ContainerRuntime } from "../runtime/types.js";

/** Repo `templates/`, the same relative path from `src/templates` and `dist/templates`. */
export const DEFAULT_TEMPLATES_DIR = fileURLToPath(new URL("../../../../templates/", import.meta.url));

/** The bundled in-container agent that every template image embeds. */
export const DEFAULT_AGENT_BUNDLE = fileURLToPath(new URL("../../../agent/dist/agent.mjs", import.meta.url));

const port = z.number().int().min(1).max(65535);

const TemplateManifest = z.object({
  id: z.string().regex(/^[a-z0-9-]+$/),
  version: z.string().regex(/^\d+\.\d+\.\d+$/),
  title: z.string().min(1),
  description: z.string(),
  image: z.string().min(1),
  ports: z.object({ preview: port, live: port, agent: port }),
  mounts: z.object({ src: z.string(), pb_data: z.string(), live: z.string(), build: z.string() }),
  resources: z.object({ memoryMb: z.number().int().min(128), cpus: z.number().positive() }),
});

export interface Template extends z.infer<typeof TemplateManifest> {
  /** Directory holding template.json, image/ and starter/. */
  dir: string;
  imageContextDir: string;
  starterDir: string;
}

export class TemplateRegistry {
  private readonly templates = new Map<string, Template>();

  /** Load every `<dir>/*\/template.json`. Throws on an invalid manifest. */
  constructor(readonly dir: string = DEFAULT_TEMPLATES_DIR) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const tdir = join(dir, entry.name);
      const manifestPath = join(tdir, "template.json");
      if (!existsSync(manifestPath)) continue;
      const parsed = TemplateManifest.safeParse(JSON.parse(readFileSync(manifestPath, "utf8")));
      if (!parsed.success) {
        throw new Error(`Invalid ${manifestPath}: ${parsed.error.issues.map((i) => i.message).join("; ")}`);
      }
      if (parsed.data.id !== entry.name) {
        throw new Error(`${manifestPath}: id "${parsed.data.id}" must match its directory name "${entry.name}"`);
      }
      const template: Template = {
        ...parsed.data,
        dir: tdir,
        imageContextDir: join(tdir, "image"),
        starterDir: join(tdir, "starter"),
      };
      for (const required of [join(template.imageContextDir, "Containerfile"), template.starterDir]) {
        if (!existsSync(required)) throw new Error(`Template ${template.id} is missing ${required}`);
      }
      this.templates.set(template.id, template);
    }
  }

  list(): Template[] {
    return [...this.templates.values()];
  }

  get(id: string): Template {
    const t = this.templates.get(id);
    if (!t) throw new Error(`Unknown template "${id}" (known: ${[...this.templates.keys()].join(", ") || "none"})`);
    return t;
  }
}

/** Order of two `x.y.z` versions: negative, zero or positive. */
export function compareVersions(a: string, b: string): number {
  const [x, y] = [a, b].map((v) => v.split(".").map(Number)) as [number[], number[]];
  return x[0]! - y[0]! || x[1]! - y[1]! || x[2]! - y[2]!;
}

export interface EnsureImageOptions {
  /** Path to `agent.mjs`. Default: `packages/agent/dist/agent.mjs`. */
  agentBundle?: string;
  /** Rebuild even if the image exists (e.g. after changing the agent). */
  force?: boolean;
  onLog?: (line: string) => void;
}

/**
 * Build the template's image if it does not exist yet. The image tag carries
 * the template version, so existing apps keep their image when a template
 * changes. Returns true if it built.
 */
export async function ensureImage(
  runtime: ContainerRuntime,
  template: Template,
  opts: EnsureImageOptions = {},
): Promise<boolean> {
  if (!opts.force && (await runtime.imageExists(template.image))) return false;

  const agentBundle = opts.agentBundle ?? DEFAULT_AGENT_BUNDLE;
  if (!existsSync(agentBundle)) {
    throw new Error(`Agent bundle not found at ${agentBundle}. Run \`pnpm build\` first.`);
  }

  const context = mkdtempSync(join(tmpdir(), `tc-image-${template.id}-`));
  try {
    cpSync(template.imageContextDir, context, { recursive: true });
    cpSync(agentBundle, join(context, "agent.mjs"));
    await runtime.buildImage(context, template.image, opts.onLog);
  } finally {
    rmSync(context, { recursive: true, force: true });
  }
  return true;
}
