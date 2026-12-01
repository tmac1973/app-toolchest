import { defineConfig } from "vitest/config";

const shared = {
  resolve: { conditions: ["source"] },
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
