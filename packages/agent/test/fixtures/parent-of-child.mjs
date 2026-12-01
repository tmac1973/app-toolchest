#!/usr/bin/env node
// Spawns a grandchild that writes its pid to argv[2], like `npm run dev` → vite.
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
writeFileSync(process.argv[2], String(child.pid));
console.log("parent ready");
setInterval(() => {}, 1000);
