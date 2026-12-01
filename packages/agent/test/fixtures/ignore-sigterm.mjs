#!/usr/bin/env node
// Ignores SIGTERM, so only SIGKILL stops it.
process.on("SIGTERM", () => console.log("ignoring SIGTERM"));
console.log("ready");
setInterval(() => {}, 1000);
