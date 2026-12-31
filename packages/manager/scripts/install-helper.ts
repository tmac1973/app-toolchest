/**
 * Small helpers for scripts/install.sh, so the shell script reads the same
 * config the manager will (defaults < config.toml < TC_* environment).
 *
 *   tsx scripts/install-helper.ts config               # resolved config as JSON
 *   tsx scripts/install-helper.ts wizard               # ask on the terminal; prints MODE and, for a network, HOST
 *   tsx scripts/install-helper.ts choose-host [MODE]   # the host for `--network auto`, with why on stderr
 *   tsx scripts/install-helper.ts conversion [HOST] [MODE]    # what changes if the config file still has lanHost; nothing otherwise
 *   tsx scripts/install-helper.ts check [HOST] [MODE]         # the config as write-config would leave it, after a look at the certificate files
 *   tsx scripts/install-helper.ts write-config [HOST] [MODE]  # convert an old config file, and set networkHost and appAddresses
 *
 * HOST and MODE may be empty, which leaves that setting as it is. MODE is `port`, `subdomain`, or
 * `localhost`, which takes network mode out of the config file.
 *   tsx scripts/install-helper.ts data-dir             # the data directory, even if the rest of the config is not valid
 *   tsx scripts/install-helper.ts caddyfile            # the host Caddyfile for that config
 *   tsx scripts/install-helper.ts names                # warnings about names that don't lead here
 *   tsx scripts/install-helper.ts certificate          # fingerprint and address of the authority's certificate
 */
import { lookup } from "node:dns/promises";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, networkInterfaces, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { addressesOf } from "../src/addresses.js";
import { convertConfig, setOutside, withNetworkHost, withoutNetwork, withSetting, type Conversion } from "../src/config-conversion.js";
import { loadConfig, readDataDir, type Config } from "../src/config.js";
import { chooseHost } from "../src/host-choice.js";
import { findHosts, hostLeadsElsewhere } from "../src/host-detect.js";
import { runWizard, type CurrentSetup } from "../src/install-wizard.js";
import { renderHostCaddyfile } from "../src/routing/caddyfile.js";
import { readAuthority } from "../src/tls/authority.js";
import { certificateFiles, checkCertificateFiles } from "../src/tls/files.js";

const configFile =
  process.env.TC_CONFIG ?? join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "app-toolchest", "config.toml");

interface Pending {
  before: string;
  after: string;
  conversion: Conversion | null;
}

/** What the config file is to become: converted if it is an old one, and with `host` as its networkHost. */
function pending(host?: string, mode?: string): Pending {
  host ||= undefined;
  const before = existsSync(configFile) ? readFileSync(configFile, "utf8") : "";
  // install.sh asks systemd what the manager's unit adds to its environment.
  const outside = setOutside(process.env, process.env.TC_UNIT_ENVIRONMENT ?? "");
  if (mode === "localhost") {
    if (outside.TC_NETWORK_HOST) {
      throw new Error(`TC_NETWORK_HOST is set in ${outside.TC_NETWORK_HOST} and would keep network mode on. Remove it there.`);
    }
    return { before, after: withoutNetwork(before), conversion: null };
  }
  const conversion = convertConfig(before, outside, host);
  const text = conversion?.text ?? before;
  let after = host ? withNetworkHost(text, host) : text;
  if (mode) {
    if (process.env.TC_APP_ADDRESSES && process.env.TC_APP_ADDRESSES !== mode) {
      throw new Error("TC_APP_ADDRESSES is set in the environment and would override --ports or --subdomains. Unset it first.");
    }
    after = withSetting(after, "appAddresses", mode);
  }
  return { before, after, conversion };
}

/** The config that `pending` leads to. */
function planned({ before, after, conversion }: Pending): Config {
  if (after === before) return loadConfig();
  try {
    return checked(after);
  } catch (err) {
    if (!conversion?.lanHost || !(err as Error).message.includes("networkHost:")) throw err;
    throw new Error(
      `${(err as Error).message}\nThe config file has lanHost = ${JSON.stringify(conversion.lanHost)}. Network mode replaces that, and needs a DNS name that leads to this machine together with every name under it. Choose one, then run: scripts/install.sh --network NAME`,
      { cause: err },
    );
  }
}

/** A name for a copy of the config file that isn't taken. */
function backupName(reason: string): string {
  const base = `${configFile}.before-${reason}`;
  let name = base;
  for (let i = 2; existsSync(name); i++) name = `${base}-${i}`;
  return name;
}

/** Read `text` the way the manager will, before the real file changes. */
function checked(text: string): Config {
  if (process.env.TC_NETWORK_HOST && text.includes("networkHost")) {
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
  // With a port per app, the host is all that has to lead here.
  if (config.appAddresses === "port") {
    const problem = await hostLeadsElsewhere(config.networkHost);
    return problem ? [problem] : [];
  }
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

/** Ask on stderr and read stdin, so that stdout carries only the answers, for install.sh. */
async function wizard(): Promise<void> {
  let current: CurrentSetup = {};
  try {
    const { networkHost, appAddresses, tls } = loadConfig();
    current = { host: networkHost, appAddresses, tls };
  } catch {
    // An old config file, which is converted next: ask as for a new install.
  }
  // The terminal edits the line and handles Ctrl-C itself.
  const reader = createInterface({ input: process.stdin, terminal: false });
  const lines = reader[Symbol.asyncIterator]();
  try {
    const choice = await runWizard(
      {
        say: (text) => process.stderr.write(`${text}\n`),
        ask: async (prompt) => {
          process.stderr.write(prompt);
          const next = await lines.next();
          return next.done ? null : next.value;
        },
        findHosts: () => findHosts(),
        hostLeadsElsewhere: (host) => hostLeadsElsewhere(host),
      },
      current,
    );
    console.log(choice.kind === "localhost" ? "localhost" : `${choice.appAddresses} ${choice.host}`);
  } finally {
    reader.close();
  }
}

async function main(command?: string, argument?: string, mode?: string): Promise<void> {
  switch (command) {
    case "config":
      process.stdout.write(JSON.stringify(loadConfig(), null, 2) + "\n");
      return;
    case "wizard": {
      await wizard();
      return;
    }
    case "choose-host": {
      let current: ReturnType<typeof loadConfig> | undefined;
      try {
        current = loadConfig();
      } catch {
        // An old config file, which is converted next.
      }
      if ((argument || current?.appAddresses) !== "port") {
        throw new Error(
          "--network auto needs a port per app: add --ports. With names for apps, DNS has to send a name and everything under it here, which you set up yourself; give that name to --network.",
        );
      }
      const found = await findHosts();
      const host = current?.networkHost;
      // One the owner gave by hand, which still works.
      if (host && !found.some((c) => c.host === host) && !(await hostLeadsElsewhere(host))) {
        found.unshift({ kind: "current", host, caveat: "The one you set up." });
      }
      const { chosen, text } = chooseHost(found, host);
      console.error(text);
      console.log(chosen.host);
      return;
    }
    case "conversion": {
      const plan = pending(argument, mode);
      if (!plan.conversion?.lanHost) return;
      const { publicUrl, caddyPort, httpsPort, networkHost, tls } = planned(plan);
      const { lanHost, removed } = plan.conversion;
      console.log(`This install serves your network over plain HTTP (lanHost = ${JSON.stringify(lanHost)}). App Toolchest now does that over HTTPS:

  - The address becomes ${publicUrl}. Port ${caddyPort} only redirects there.
  - ${tls === "internal" ? "Every device has to trust this server's certificate once, and the" : "The"} firewall has to let port ${httpsPort} in.
  - You log in again, coding agents sign in again at the new address, and existing git clones need it too.
  - Apps, their history and their data stay as they are.

In ${configFile}, lanHost becomes networkHost = ${JSON.stringify(networkHost)}${removed.length > 0 ? `, and ${removed.join(" and ")} ${removed.length > 1 ? "go" : "goes"}` : ""}. A copy of the old file stays beside it.`);
      return;
    }
    case "check": {
      const config = planned(pending(argument, mode));
      const files = certificateFiles(config);
      if (files) checkCertificateFiles(files);
      process.stdout.write(JSON.stringify(config, null, 2) + "\n");
      return;
    }
    case "write-config": {
      const plan = pending(argument, mode);
      if (plan.after === plan.before) return;
      planned(plan);
      mkdirSync(dirname(configFile), { recursive: true });
      if (plan.conversion || mode === "localhost") {
        const copy = backupName(plan.conversion ? "network-mode" : "localhost");
        copyFileSync(configFile, copy);
        console.log(`${plan.conversion ? "Converted" : "Took network mode out of"} ${configFile}. The old one is ${copy}`);
      }
      writeFileSync(configFile, plan.after);
      return;
    }
    case "data-dir":
      process.stdout.write(readDataDir());
      return;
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
      throw new Error("usage: install-helper config|choose-host [MODE]|wizard|conversion|check|write-config [HOST] [MODE]|data-dir|caddyfile|names|certificate");
  }
}

main(...process.argv.slice(2)).catch((err: unknown) => {
  console.error((err as Error).message);
  process.exitCode = 1;
});
