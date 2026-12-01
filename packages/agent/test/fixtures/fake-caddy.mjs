#!/usr/bin/env node
// Fake `caddy run` for agent tests: stays up until SIGTERM.
console.log("caddy: serving");
process.on("SIGTERM", () => process.exit(0));
setInterval(() => {}, 1000);
