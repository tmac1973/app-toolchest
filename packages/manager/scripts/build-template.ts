/**
 * Build a template's container image.
 * Usage: tsx scripts/build-template.ts <template-id> [--force]
 */
import { loadConfig } from "../src/config.js";
import { createRuntime } from "../src/runtime/index.js";
import { ensureImage, TemplateRegistry } from "../src/templates/registry.js";

const args = process.argv.slice(2);
const id = args.find((a) => !a.startsWith("--"));
if (!id) {
  console.error("usage: build-template <template-id> [--force]");
  process.exit(2);
}

const runtime = createRuntime(loadConfig());
try {
  const template = new TemplateRegistry().get(id);
  console.info(`[build-template] ${template.image}`);
  const built = await ensureImage(runtime, template, {
    force: args.includes("--force"),
    onLog: (line) => console.info(line),
  });
  console.info(built ? `[build-template] built ${template.image}` : `[build-template] ${template.image} already exists (use --force to rebuild)`);
} finally {
  await runtime.close();
}
