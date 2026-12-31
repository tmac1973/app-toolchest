import { mkdirSync, readFileSync } from "node:fs";
import { isIP } from "node:net";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parse as parseToml } from "smol-toml";
import { z } from "zod";

const hostPort = z
  .string()
  .regex(/^[^\s:]+:\d{1,5}$/, "expected host:port, e.g. 127.0.0.1:7700");

const portRange = z
  .string()
  .regex(/^\d{1,5}-\d{1,5}$/, "expected start-end, e.g. 41000-41999")
  .transform((s, ctx) => {
    const [start, end] = s.split("-").map(Number) as [number, number];
    if (start < 1024 || end > 65535 || start > end) {
      ctx.addIssue({ code: "custom", message: "range must be within 1024-65535 and start <= end" });
      return z.NEVER;
    }
    return { start, end };
  });

/** On/off. Environment values are strings, and "false" would be truthy, so every spelling is listed. */
const flag = z
  .union([z.boolean(), z.enum(["true", "false", "1", "0"])], { error: "expected true or false (or 1 or 0)" })
  .transform((v) => v === true || v === "true" || v === "1");

/** Whoever reaches Caddy's admin API controls its routes, and it has no login. */
const loopbackUrl = z.url().transform((u, ctx) => {
  const host = new URL(u).hostname;
  if (host !== "localhost" && host !== "[::1]" && !/^127(\.\d{1,3}){3}$/.test(host)) {
    ctx.addIssue({
      code: "custom",
      message: `must be on this machine (localhost, 127.0.0.1 or [::1]), not "${host}": Caddy's admin API has no login and is plain HTTP, so anyone who can reach it over a network could redirect every site`,
    });
    return z.NEVER;
  }
  return u.replace(/\/+$/, "");
});

/** What apps are reached at in network mode. Which hosts work depends on `appAddresses`. */
const networkHost = z.string().transform((s) => s.trim().toLowerCase());

/** Why `host` can't be the network host, or null. */
export function hostProblem(host: string, appAddresses: "subdomain" | "port"): string | null {
  const labels = host.split(".");
  const ip = isIP(host);
  const numeric = /^\d+$/.test(labels.at(-1)!);
  const named = labels.every((l) => /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(l)) && host.length <= 200;
  if (labels.at(-1) === "localhost") return "always means the machine that looks it up; leave networkHost out to use localhost";
  if (appAddresses === "port") {
    if (ip === 4) return /^(127\.|0\.)/.test(host) ? "is not an address other devices can reach" : null;
    if (ip === 6) return "is an IPv6 address; use an IPv4 address or a name";
    return !named || numeric ? "is not a DNS name or an IPv4 address (without a port or https://)" : null;
  }
  if (ip || numeric) return 'is an address; apps need names under it, so use a DNS name such as toolchest.home.arpa, or set appAddresses = "port"';
  if (!named) return "is not a DNS name (letters, digits, dashes and dots, without a port or https://)";
  if (labels.length < 2) return "needs a dot, e.g. toolchest.home.arpa: browsers don't trust a certificate for every name under a single word";
  if (labels.at(-1) === "local") return "ends in .local, which mDNS answers, and mDNS can't give names to the apps under it";
  return null;
}

/** Addresses or networks, as a list or as text with commas, which is all an environment variable can hold. */
const addressRanges = z.preprocess(
  (v) => (typeof v === "string" ? v.split(/[\s,]+/).filter(Boolean) : v),
  z
    .array(
      z.string().superRefine((range, ctx) => {
        const [address, bits, ...rest] = range.split("/") as [string, string?, ...string[]];
        const max = { 0: 0, 4: 32, 6: 128 }[isIP(address)]!;
        if (max === 0 || rest.length > 0 || (bits !== undefined && !(/^\d{1,3}$/.test(bits) && Number(bits) <= max))) {
          ctx.addIssue({ code: "custom", message: `"${range}" is not an address or a network such as 192.168.1.5 or 10.0.0.0/24` });
        } else if (Number(bits) === 0) {
          ctx.addIssue({ code: "custom", message: `"${range}" is every address there is, so anyone could pose as the proxy` });
        }
      }),
    )
    .min(1, "needs the address of your proxy"),
);

const configSchema = z.object({
  dataDir: z.string().min(1),
  listen: hostPort,
  publicUrl: z.url().transform((u) => u.replace(/\/+$/, "")),
  caddyAdmin: loopbackUrl,
  caddyPort: z.coerce.number().int().min(1).max(65535),
  portRange,
  networkHost: networkHost.optional(),
  appAddresses: z.enum(["subdomain", "port"]),
  appPortRange: portRange,
  httpsPort: z.coerce.number().int().min(1).max(65535),
  tls: z.enum(["internal", "files", "proxy"]),
  tlsCert: z.string().min(1).optional(),
  tlsKey: z.string().min(1).optional(),
  trustedProxies: addressRanges.optional(),
  podmanSocket: z.string().min(1),
  allowExec: flag,
});

export type Config = z.infer<typeof configSchema>;

/** Config keys and the environment variable that overrides each one. */
export const ENV_KEYS = {
  dataDir: "TC_DATA_DIR",
  listen: "TC_LISTEN",
  publicUrl: "TC_PUBLIC_URL",
  caddyAdmin: "TC_CADDY_ADMIN",
  caddyPort: "TC_CADDY_PORT",
  portRange: "TC_PORT_RANGE",
  networkHost: "TC_NETWORK_HOST",
  appAddresses: "TC_APP_ADDRESSES",
  appPortRange: "TC_APP_PORT_RANGE",
  httpsPort: "TC_HTTPS_PORT",
  tls: "TC_TLS",
  tlsCert: "TC_TLS_CERT",
  tlsKey: "TC_TLS_KEY",
  trustedProxies: "TC_TRUSTED_PROXIES",
  podmanSocket: "TC_PODMAN_SOCKET",
  allowExec: "TC_ALLOW_EXEC",
} as const satisfies Record<keyof Config, string>;

/** Settings from before network mode. scripts/install.sh converts them: see config-conversion.ts. */
const RETIRED = { lanHost: "TC_LAN_HOST", appDomain: "TC_APP_DOMAIN" } as const;

export interface LoadConfigOptions {
  env?: NodeJS.ProcessEnv;
  home?: string;
  /** Explicit config file path. Defaults to `$TC_CONFIG` or `~/.config/app-toolchest/config.toml`. */
  configFile?: string;
}

function expandHome(p: string, home: string): string {
  return p === "~" || p.startsWith("~/") ? join(home, p.slice(1)) : p;
}

function readConfigFile(path: string): Record<string, unknown> {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw err;
  }
  try {
    return parseToml(text);
  } catch (err) {
    throw new Error(`Invalid TOML in ${path}: ${(err as Error).message}`, { cause: err });
  }
}

/** The parts of `opts` that decide where things are. */
function places(opts: LoadConfigOptions) {
  const env = opts.env ?? process.env;
  const home = opts.home ?? homedir();
  return {
    env,
    home,
    configFile: opts.configFile ?? env.TC_CONFIG ?? join(env.XDG_CONFIG_HOME ?? join(home, ".config"), "app-toolchest", "config.toml"),
    defaultDataDir: join(env.XDG_DATA_HOME ?? join(home, ".local", "share"), "app-toolchest"),
  };
}

/** Only the data directory, whatever else is wrong with the config: uninstalling has to work with an old one. */
export function readDataDir(opts: LoadConfigOptions = {}): string {
  const { env, home, configFile, defaultDataDir } = places(opts);
  const dir = env.TC_DATA_DIR || (readConfigFile(configFile).dataDir ?? defaultDataDir);
  if (typeof dir !== "string" || dir === "") throw new Error(`Invalid configuration: dataDir in ${configFile} is not a path.`);
  return resolve(expandHome(dir, home));
}

/**
 * Load config. Precedence: built-in defaults < config file < environment.
 * Does not touch the filesystem except to read the config file.
 */
export function loadConfig(opts: LoadConfigOptions = {}): Config {
  const { env, home, configFile, defaultDataDir } = places(opts);
  const runtimeDir = env.XDG_RUNTIME_DIR ?? `/run/user/${process.getuid?.() ?? 1000}`;

  const defaults: Record<string, unknown> = {
    dataDir: defaultDataDir,
    listen: "127.0.0.1:7700",
    publicUrl: "http://localhost:8080",
    caddyAdmin: "http://127.0.0.1:2019",
    caddyPort: 8080,
    portRange: "41000-41999",
    appAddresses: "subdomain",
    appPortRange: "9000-9999",
    httpsPort: 8443,
    tls: "internal",
    podmanSocket: join(runtimeDir, "podman", "podman.sock"),
    allowExec: true,
  };

  const fromFile = readConfigFile(configFile);

  for (const [key, envName] of Object.entries(RETIRED)) {
    const where = env[envName] ? `${envName} in the environment` : key in fromFile ? `${key} in ${configFile}` : null;
    if (where) {
      throw new Error(`Invalid configuration: ${where} is a setting App Toolchest no longer has. Run scripts/install.sh, which converts the config file or says what to do.`);
    }
  }

  const unknownKeys = Object.keys(fromFile).filter((k) => !(k in ENV_KEYS));
  if (unknownKeys.length > 0) {
    throw new Error(`Unknown key(s) in ${configFile}: ${unknownKeys.join(", ")}`);
  }

  const fromEnv: Record<string, unknown> = {};
  for (const [key, envName] of Object.entries(ENV_KEYS)) {
    const value = env[envName];
    if (value !== undefined && value !== "") fromEnv[key] = value;
  }

  const merged = { ...defaults, ...fromFile, ...fromEnv };
  const isSet = (key: keyof Config) => key in fromFile || key in fromEnv;
  // The port of the proxy in front, which has its own and most likely the usual one.
  if (merged.tls === "proxy" && !isSet("httpsPort")) merged.httpsPort = 443;
  for (const key of ["dataDir", "podmanSocket", "tlsCert", "tlsKey"] as const) {
    if (typeof merged[key] === "string") merged[key] = resolve(expandHome(merged[key], home));
  }

  const result = configSchema.safeParse(merged);
  if (!result.success) {
    const detail = result.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
    throw new Error(`Invalid configuration: ${detail}`);
  }
  const config = result.data;
  const invalid = (message: string) => new Error(`Invalid configuration: ${message}`);
  const named = (key: keyof Config) => `${key} (${ENV_KEYS[key]})`;
  for (const [key, mode] of [["tlsCert", "files"], ["tlsKey", "files"], ["trustedProxies", "proxy"]] as const) {
    if (config.tls === mode && !config[key]) throw invalid(`tls = "${mode}" needs ${named(key)}.`);
    if (config.tls !== mode && config[key]) throw invalid(`${named(key)} only works with tls = "${mode}".`);
  }
  if (config.tls !== "internal" && !config.networkHost) throw invalid(`tls = "${config.tls}" needs ${named("networkHost")}.`);
  if (config.appAddresses === "port") {
    if (!config.networkHost) throw invalid(`appAddresses = "port" needs ${named("networkHost")}.`);
    if (config.tls === "proxy") throw invalid('appAddresses = "port" doesn\'t work behind a proxy (tls = "proxy").');
    checkAppPortRange(config, invalid);
  }
  if (config.networkHost) {
    const problem = hostProblem(config.networkHost, config.appAddresses);
    if (problem) throw invalid(`networkHost: "${config.networkHost}" ${problem}`);
    if (isSet("publicUrl")) {
      throw new Error(
        `Invalid configuration: publicUrl can't be set together with networkHost, which decides every address. Remove it from ${configFile} or the environment (${ENV_KEYS.publicUrl}).`,
      );
    }
    // A proxy may well use the same port on a machine of its own.
    if (config.tls !== "proxy" && config.httpsPort === config.caddyPort) {
      throw new Error(`Invalid configuration: httpsPort and caddyPort are both ${config.httpsPort}; the HTTP port needs one of its own.`);
    }
    config.publicUrl = `https://${config.networkHost}${config.httpsPort === 443 ? "" : `:${config.httpsPort}`}`;
  }
  return config;
}

/** Caddy listens on these for apps, on every interface, so nothing else may use them. */
function checkAppPortRange(config: Config, invalid: (message: string) => Error): void {
  const { start, end } = config.appPortRange;
  const range = `appPortRange ${start}-${end}`;
  if (start <= config.portRange.end && config.portRange.start <= end) {
    throw invalid(`${range} overlaps portRange ${config.portRange.start}-${config.portRange.end}.`);
  }
  const taken = {
    httpsPort: config.httpsPort,
    caddyPort: config.caddyPort,
    listen: listenAddress(config).port,
    caddyAdmin: Number(new URL(config.caddyAdmin).port),
  };
  for (const [key, port] of Object.entries(taken)) {
    if (port >= start && port <= end) throw invalid(`${range} contains ${key}'s port ${port}.`);
  }
}

/** Create the data directory (mode 0700) if it is missing. */
export function ensureDataDir(config: Config): void {
  mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
}

export function listenAddress(config: Config): { hostname: string; port: number } {
  const idx = config.listen.lastIndexOf(":");
  return { hostname: config.listen.slice(0, idx), port: Number(config.listen.slice(idx + 1)) };
}
