// Bundle the agent into one dependency-free file for the template image.
import { build } from "esbuild";

await build({
  entryPoints: ["src/index.ts"],
  outfile: "dist/agent.mjs",
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node26",
  conditions: ["source"],
  sourcemap: "inline",
  legalComments: "none",
  logLevel: "warning",
});
