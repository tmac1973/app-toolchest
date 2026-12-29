/**
 * Small helpers for scripts/install.sh, so the shell script reads the same
 * config the manager will (defaults < config.toml < TC_* environment).
 *
 *   tsx scripts/install-helper.ts config               # resolved config as JSON
 *   tsx scripts/install-helper.ts check [HOST]         # the same, as if networkHost were HOST, after a look at the certificate files
 *   tsx scripts/install-helper.ts set-network HOST     # write networkHost to the config file
 *   tsx scripts/install-helper.ts caddyfile            # the host Caddyfile for that config
 *   tsx scripts/install-helper.ts names                # warnings about names that don't lead here
 *   tsx scripts/install-helper.ts certificate          # fingerprint and address of the authority's certificate
 */
import { lookup } from "node:dns/promises";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, networkInterfaces, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { addressesOf } from "../src/addresses.js";
import { loadConfig, type Config } from "../src/config.js";
import { renderHostCaddyfile } from "../src/routing/caddyfile.js";
import { readAuthority } from "../src/tls/authority.js";
import { certificateFiles, checkCertificateFiles } from "../src/tls/files.js";

const configFile =
  process.env.TC_CONFIG ?? join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "app-toolchest", "config.toml");

/** The config file's text with `networkHost` set to `host`. Everything else stays, comments included. */
function withNetworkHost(host: string): string {
  const text = existsSync(configFile) ? readFileSync(configFile, "utf8") : "";
  const line = `networkHost = ${JSON.stringify(host)}`;
  const existing = /^[ \t]*networkHost[ \t]*=.*$/m;
  if (existing.test(text)) return text.replace(existing, () => line);
  return `${text}${text === "" || text.endsWith("\n") ? "" : "\n"}${line}\n`;
}

/** Read `text` the way the manager will, before the real file changes. */
function checked(text: string): Config {
  if (process.env.TC_NETWORK_HOST) {
    throw new Error("TC_NETWORK_HOST is set in the environment and would override --network. Unset it first.");
  }
  const dir = mkdtempSync(join(tmpdir(), "tc-config-"));
  const draft = join(dir, "config.toml");
  try {
    writeFileSync(draft, text, { mode: 0o600 });
    return loadConfig({ configFile: draft });
  } catch (err) {
    throw new Error((err as Error).message.replaceAll(draft, configFile), { cause: err });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function nameWarnings(config: Config): Promise<string[]> {
  if (!config.networkHost) return [];
  const mine = new Set(Object.values(networkInterfaces()).flatMap((list) => (list ?? []).map((a) => a.address)));
  const warnings: string[] = [];
  for (const name of [config.networkHost, `check.${config.networkHost}`]) {
    const found = (await lookup(name, { all: true }).catch(() => [])).map((a) => a.address);
    if (found.length === 0) warnings.push(`${name} does not resolve.`);
    // Behind a proxy the names lead there, wherever it is.
    else if (config.tls !== "proxy" && !found.some((a) => mine.has(a))) warnings.push(`${name} resolves to ${found.join(", ")}, which is not this machine.`);
  }
  return warnings;
}

async function main(command?: string, argument?: string): Promise<void> {
  switch (command) {
    case "config":
      process.stdout.write(JSON.stringify(loadConfig(), null, 2) + "\n");
      return;
    case "check": {
      const config = argument ? checked(withNetworkHost(argument)) : loadConfig();
      const files = certificateFiles(config);
      if (files) checkCertificateFiles(files);
      process.stdout.write(JSON.stringify(config, null, 2) + "\n");
      return;
    }
    case "set-network": {
      if (!argument) throw new Error("set-network needs a host name");
      const text = withNetworkHost(argument);
      checked(text);
      mkdirSync(dirname(configFile), { recursive: true });
      writeFileSync(configFile, text);
      return;
    }
    case "caddyfile":
      process.stdout.write(renderHostCaddyfile(loadConfig()));
      return;
    case "names":
      for (const w of await nameWarnings(loadConfig())) console.log(w);
      return;
    case "certificate": {
      const config = loadConfig();
      // Caddy makes the authority when it first starts.
      for (let i = 0; i < 30 && !readAuthority(config); i++) await sleep(500);
      const authority = readAuthority(config);
      if (!authority) throw new Error("Caddy has not made its certificate authority.");
      console.log(authority.fingerprint);
      console.log(addressesOf(config).certificate);
      return;
    }
    default:
      throw new Error("usage: install-helper config|check [HOST]|set-network HOST|caddyfile|names|certificate");
  }
}

main(...process.argv.slice(2)).catch((err: unknown) => {
  console.error((err as Error).message);
  process.exitCode = 1;
});
