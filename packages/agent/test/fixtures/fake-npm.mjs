#!/usr/bin/env node
// Fake `npm` for agent tests: `ci`, `install`, `run dev`, `run build`.
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";

const args = process.argv.slice(2);
const cwd = process.cwd();
const record = (what) => process.env.FAKE_NPM_LOG && appendFileSync(process.env.FAKE_NPM_LOG, `${what} ${basename(cwd)}\n`);

if (args[0] === "ci" || args[0] === "install") {
  record(args[0]);
  if (existsSync(join(cwd, "FAIL_INSTALL"))) {
    console.error("npm ERR! fake install failure");
    process.exit(1);
  }
  mkdirSync(join(cwd, "node_modules"), { recursive: true });
  console.log("added 42 packages");
  process.exit(0);
}

if (args[0] === "run" && args[1] === "dev") {
  record("dev");
  console.log("VITE ready");
  process.on("SIGTERM", () => process.exit(0));
  setInterval(() => {}, 1000);
} else if (args[0] === "run" && args[1] === "build") {
  record("build");
  if (existsSync(join(cwd, "FAIL_BUILD"))) {
    console.error("error TS2322: fake type error");
    process.exit(1);
  }
  mkdirSync(join(cwd, "dist"), { recursive: true });
  writeFileSync(join(cwd, "dist", "index.html"), `<h1>${basename(cwd)}</h1>`);
  console.log("built in 0.1s");
  process.exit(0);
} else {
  console.error(`fake-npm: unsupported args ${args.join(" ")}`);
  process.exit(2);
}
