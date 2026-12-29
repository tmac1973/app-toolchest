/**
 * Small helpers for scripts/install.sh, so the shell script reads the same
 * config the manager will (defaults < config.toml < TC_* environment).
 *
 *   tsx scripts/install-helper.ts config      # resolved config as JSON
 *   tsx scripts/install-helper.ts caddyfile   # the host Caddyfile for that config
 */
import { loadConfig } from "../src/config.js";
import { renderHostCaddyfile } from "../src/routing/caddyfile.js";

const config = loadConfig();
switch (process.argv[2]) {
  case "config":
    process.stdout.write(JSON.stringify(config, null, 2) + "\n");
    break;
  case "caddyfile":
    process.stdout.write(renderHostCaddyfile(config));
    break;
  default:
    console.error("usage: install-helper config|caddyfile");
    process.exit(2);
}
