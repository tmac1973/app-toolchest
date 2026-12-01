/**
 * Regenerate the generated pages of the docs site.
 * Usage: pnpm docs:gen
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { listAllTools, renderToolReference } from "../src/mcp/tool-docs.js";
import { makeDeps } from "../src/testing/stack.test-helper.js";

const out = fileURLToPath(new URL("../../../docs/reference/mcp-tools.md", import.meta.url));
const deps = makeDeps();
try {
  mkdirSync(fileURLToPath(new URL("../../../docs/reference/", import.meta.url)), { recursive: true });
  writeFileSync(out, renderToolReference(await listAllTools(deps)));
  console.info(`[docs:gen] wrote ${out}`);
} finally {
  await deps.runtime.close();
  await deps.browser.close();
}
