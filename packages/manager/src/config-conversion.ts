import { isDeepStrictEqual } from "node:util";
import { parse as parseToml } from "smol-toml";
import { ENV_KEYS } from "./config.js";

/**
 * Moves a config file from `lanHost`, network access over plain HTTP, to
 * network mode. For scripts/install.sh, before anything loads the config. It
 * edits the text, so that comments and everything else in the file stay.
 */

export interface Conversion {
  /** The file's new text. */
  text: string;
  /** The `lanHost` it had. Without one, only a default `appDomain` was dropped. */
  lanHost: string | null;
  /** Keys that are gone and have no successor. */
  removed: string[];
}

/** Environment variables that are set where the installer can't change them, and where that is. */
export type SetOutside = Record<string, string>;

const GUIDE = "https://tmac1973.github.io/app-toolchest/network";

/** The start of a line that sets `key`, however the key is quoted. */
const assignment = (key: string) => String.raw`^[ \t]*(?:${key}|"${key}"|'${key}')[ \t]*=`;

function without(text: string, key: string): string {
  return text.replace(new RegExp(String.raw`${assignment(key)}.*(?:\r?\n|$)`, "m"), "");
}

/** `text` with the text setting `key` set to `value`. */
export function withSetting(text: string, key: string, value: string): string {
  const line = `${key} = ${JSON.stringify(value)}`;
  const old = new RegExp(String.raw`${assignment(key)}[ \t]*(?:"[^"\n]*"|'[^'\n]*')`, "m");
  if (old.test(text)) return text.replace(old, () => line);
  return `${text}${text === "" || text.endsWith("\n") ? "" : "\n"}${line}\n`;
}

/** `text` with `networkHost` set to `host`. */
export function withNetworkHost(text: string, host: string): string {
  return withSetting(text, "networkHost", host);
}

/** Settings that only mean something in network mode, or did before it. */
const NETWORK_KEYS = ["networkHost", "appAddresses", "tls", "tlsCert", "tlsKey", "trustedProxies", "lanHost", "appDomain"];

/** `text` without network mode, so that App Toolchest serves this computer only. */
export function withoutNetwork(text: string): string {
  const old = parseToml(text);
  if (!NETWORK_KEYS.some((key) => key in old)) return text;
  const expected: Record<string, unknown> = { ...old };
  // A list may run over several lines.
  let result = text.replace(new RegExp(String.raw`${assignment("trustedProxies")}\s*\[[^\]]*\].*(?:\r?\n|$)`, "m"), "");
  // With lanHost, publicUrl is the address it went with.
  for (const key of "lanHost" in old ? [...NETWORK_KEYS, "publicUrl"] : NETWORK_KEYS) {
    delete expected[key];
    result = without(result, key);
  }
  if (!isDeepStrictEqual(readBack(result), expected)) {
    throw new Error(`The config file is written in a way this script can't edit safely. Remove ${NETWORK_KEYS.join(", ")} from it yourself.`);
  }
  // Network mode takes its addresses from the host. Without it, publicUrl has to name Caddy's port.
  const { caddyPort, publicUrl } = expected;
  if (publicUrl === undefined && typeof caddyPort === "number" && caddyPort !== 8080) {
    return withSetting(result, "publicUrl", `http://localhost${caddyPort === 80 ? "" : `:${caddyPort}`}`);
  }
  return result;
}

/**
 * The converted file, or null if there is nothing to convert. Throws, saying
 * what to do, if only the owner can decide. `host` is the name given to
 * `--network`, which wins over the one in the file.
 */
export function convertConfig(text: string, outside: SetOutside = {}, host?: string): Conversion | null {
  const old = parseToml(text);
  const { lanHost, appDomain, publicUrl } = old;

  for (const name of ["TC_LAN_HOST", "TC_APP_DOMAIN"]) {
    if (outside[name]) {
      throw new Error(
        `${name} is set in ${outside[name]}, and App Toolchest no longer has that setting. Remove it there. To serve other devices, run: scripts/install.sh --network HOST`,
      );
    }
  }
  if (outside.TC_PUBLIC_URL && (lanHost !== undefined || old.networkHost !== undefined || host)) {
    throw new Error(`TC_PUBLIC_URL is set in ${outside.TC_PUBLIC_URL}. In network mode the host name decides the address, so remove it there.`);
  }
  if (lanHost === undefined && appDomain === undefined) return null;

  const plainDomain = appDomain === undefined || appDomain === "localhost" || appDomain === lanHost;
  if (!plainDomain || (lanHost !== undefined && publicUrl !== undefined && !isOurs(publicUrl, lanHost))) {
    throw new Error(behindProxy(publicUrl, appDomain));
  }

  const expected: Record<string, unknown> = { ...old };
  const removed: string[] = [];
  const drop = (key: string) => {
    if (!(key in expected)) return;
    delete expected[key];
    text = without(text, key);
    removed.push(key);
  };
  drop("appDomain");
  if (lanHost !== undefined) {
    drop("publicUrl");
    delete expected.lanHost;
    if (old.networkHost === undefined) {
      text = text.replace(new RegExp(assignment("lanHost"), "m"), "networkHost =");
      expected.networkHost = lanHost;
    } else {
      text = without(text, "lanHost");
    }
    if (host) {
      text = withNetworkHost(text, host);
      expected.networkHost = host;
    }
  }
  if (!isDeepStrictEqual(readBack(text), { ...expected })) {
    throw new Error(
      `The config file is written in a way this script can't edit safely. Edit it yourself: replace lanHost with networkHost, and remove appDomain and publicUrl. See ${GUIDE}`,
    );
  }
  return { text, lanHost: lanHost === undefined ? null : typeof lanHost === "string" ? lanHost : JSON.stringify(lanHost), removed };
}

function readBack(text: string): Record<string, unknown> | null {
  try {
    return { ...parseToml(text) };
  } catch {
    return null;
  }
}

/** Whether App Toolchest itself answered at this address. It never did HTTPS with `lanHost`. */
function isOurs(url: unknown, lanHost: unknown): boolean {
  if (typeof url !== "string" || !URL.canParse(url)) return false;
  const { protocol, hostname } = new URL(url);
  const lan = typeof lanHost === "string" ? lanHost.toLowerCase() : null;
  const own = hostname === "localhost" || hostname === "[::1]" || /^127(\.\d{1,3}){3}$/.test(hostname);
  return protocol === "http:" && (own || hostname === lan);
}

function behindProxy(publicUrl: unknown, appDomain: unknown): string {
  const url = typeof publicUrl === "string" && URL.canParse(publicUrl) ? new URL(publicUrl) : null;
  const settings = [
    `networkHost = ${JSON.stringify(url?.hostname ?? String(appDomain))}`,
    'tls = "proxy"',
    'trustedProxies = ["ADDRESS OF YOUR PROXY"]',
    ...(url?.port ? [`httpsPort = ${url.port}`] : []),
  ];
  return `This config serves App Toolchest at addresses of your own, probably through a reverse proxy. That works differently now, and only you know how yours is set up.
Remove lanHost, appDomain and publicUrl from the config file, and put these in their place:
${settings.map((s) => `  ${s}`).join("\n")}
Apps are then served right under networkHost, as <app>.<networkHost>. See ${GUIDE}#behind-your-own-proxy`;
}

/** What `outside` is for this process and for the manager's unit, whose own settings the installer never sees. */
export function setOutside(env: NodeJS.ProcessEnv, unitEnvironment: string): SetOutside {
  const found: SetOutside = {};
  for (const name of [...Object.values(ENV_KEYS), "TC_LAN_HOST", "TC_APP_DOMAIN"]) {
    if (new RegExp(String.raw`(?:^|\s)["']?${name}=[^\s"']`).test(unitEnvironment)) found[name] = "the environment of the systemd unit";
    if (env[name]) found[name] = "the environment";
  }
  return found;
}
