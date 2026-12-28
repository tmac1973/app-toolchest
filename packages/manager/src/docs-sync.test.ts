import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { ENV_KEYS } from "./config.js";
import { listAllTools, renderToolReference } from "./mcp/tool-docs.js";
import { makeDeps } from "./testing/stack.test-helper.js";

/** The parts of docs/ that must follow the code. See docs/development.md. */

const repoFile = (path: string) => readFileSync(fileURLToPath(new URL(`../../../${path}`, import.meta.url)), "utf8");
const doc = (path: string) => repoFile(`docs/${path}`);
const deps = makeDeps();

afterAll(async () => {
  await deps.runtime.close();
  await deps.browser.close();
});

describe("docs stay in sync with the code", () => {
  it("docs/reference/mcp-tools.md matches the MCP server (run `pnpm docs:gen` to fix)", async () => {
    expect(doc("reference/mcp-tools.md")).toBe(renderToolReference(await listAllTools(deps)));
  });

  it("every template has a page that names its version, and the sidebar and README link it", () => {
    for (const { id, version } of deps.templates.list()) {
      expect(doc(`templates/${id}.md`)).toContain(`\`${id}\` ${version}`);
      expect(doc(".vitepress/config.mts")).toContain(`/templates/${id}"`);
      expect(repoFile("README.md")).toContain(`docs/templates/${id}.md`);
    }
  });

  it("docs/configuration.md lists every config key and environment variable", () => {
    const page = doc("configuration.md");
    const missing = Object.entries(ENV_KEYS).filter(([key, env]) => !page.includes(`\`${key}\``) || !page.includes(`\`${env}\``));
    expect(missing).toEqual([]);
  });

  it("docs/install.md shows the same Chromium package lists as scripts/check-deps.sh", () => {
    const script = repoFile("scripts/check-deps.sh");
    const list = (name: string) =>
      (new RegExp(`^${name}="([^"]*)"`, "m").exec(script)?.[1] ?? "").split(/[\s\\]+/).filter(Boolean);
    // Each install command in the docs, joined across its continuation lines.
    const commands = doc("install.md").replace(/\\\n\s*/g, " ").split("\n");
    for (const [name, prefix] of [["APT_BROWSER_PKGS", "sudo apt install "], ["DNF_BROWSER_PKGS", "sudo dnf install "]] as const) {
      const pkgs = list(name);
      expect(pkgs.length, name).toBeGreaterThan(10);
      const documented = commands.find((line) => line.startsWith(prefix) && pkgs.every((p) => line.split(/\s+/).includes(p)));
      expect(documented, `docs/install.md has a "${prefix}" line with every package in ${name}`).toBeDefined();
    }
  });
});
