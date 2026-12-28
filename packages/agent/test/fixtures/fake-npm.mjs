#!/usr/bin/env node
// Fake `npm` for agent tests: `ci`, `install`, `run dev`, `run build`.
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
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
  if (existsSync(join(cwd, "FAIL_DEV"))) {
    console.error("error: fake config error");
    process.exit(1);
  }
  const port = Number(process.env.FAKE_VITE_PORT);
  if (port) createServer().listen(port, existsSync(join(cwd, "LOCAL_ONLY")) ? "127.0.0.1" : "0.0.0.0");
  console.log("VITE ready");
  process.on("SIGTERM", () => process.exit(0));
  setInterval(() => {}, 1000);
} else if (args[0] === "run" && args[1] === "build") {
  record("build");
  if (existsSync(join(cwd, "FAIL_BUILD"))) {
    console.error("error TS2322: fake type error");
    process.exit(1);
  }
  if (existsSync(join(cwd, "HANG_BUILD"))) {
    // Like `npm run build` → vite: a child that shares our output.
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "inherit" });
    writeFileSync(join(cwd, "pids"), `${process.pid} ${child.pid}`);
    console.log("hanging");
    await new Promise(() => {});
  }
  mkdirSync(join(cwd, "dist"), { recursive: true });
  writeFileSync(join(cwd, "dist", "index.html"), `<h1>${basename(cwd)}</h1>`);
  console.log("built in 0.1s");
  process.exit(0);
} else {
  console.error(`fake-npm: unsupported args ${args.join(" ")}`);
  process.exit(2);
}
