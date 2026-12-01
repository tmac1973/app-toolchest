import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { ENV_KEYS } from "./config.js";
import { listAllTools, renderToolReference } from "./mcp/tool-docs.js";
import { makeDeps } from "./testing/stack.test-helper.js";

/** The parts of docs/ that must follow the code. See docs/development.md. */

const doc = (path: string) => readFileSync(fileURLToPath(new URL(`../../../docs/${path}`, import.meta.url)), "utf8");
const deps = makeDeps();

afterAll(async () => {
  await deps.runtime.close();
  await deps.browser.close();
});

describe("docs stay in sync with the code", () => {
  it("docs/reference/mcp-tools.md matches the MCP server (run `pnpm docs:gen` to fix)", async () => {
    expect(doc("reference/mcp-tools.md")).toBe(renderToolReference(await listAllTools(deps)));
  });

  it("docs/configuration.md lists every config key and environment variable", () => {
    const page = doc("configuration.md");
    const missing = Object.entries(ENV_KEYS).filter(([key, env]) => !page.includes(`\`${key}\``) || !page.includes(`\`${env}\``));
    expect(missing).toEqual([]);
  });
});
