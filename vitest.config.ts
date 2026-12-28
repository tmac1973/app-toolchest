import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const src = (path: string) => fileURLToPath(new URL(`./packages/${path}`, import.meta.url));

// Tests run the workspace packages from their TypeScript source, never from dist/, so a fresh
// checkout (CI) needs no build first and a stale dist/ can't hide a change. Vitest hands linked
// workspace packages to Node, which ignores the "source" export condition, hence the aliases.
const shared = {
  resolve: {
    conditions: ["source"],
    alias: [
      { find: /^@toolchest\/shared$/, replacement: src("shared/src/index.ts") },
      { find: /^@toolchest\/shared\/agent-api$/, replacement: src("shared/src/agent-api.ts") },
      { find: /^@toolchest\/shared\/template$/, replacement: src("shared/src/template.ts") },
    ],
  },
};

export default defineConfig({
  test: {
    projects: [
      {
        ...shared,
        test: {
          name: "unit",
          include: ["packages/*/src/**/*.test.ts", "scripts/**/*.test.ts"],
          exclude: ["**/*.podman.test.ts", "**/node_modules/**", "**/dist/**"],
        },
      },
      {
        ...shared,
        test: {
          name: "podman",
          include: ["packages/*/src/**/*.podman.test.ts"],
          globalSetup: ["scripts/require-podman.ts"],
          testTimeout: 120_000,
          hookTimeout: 120_000,
        },
      },
    ],
  },
});
