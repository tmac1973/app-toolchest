import { X509Certificate } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { addressesOf } from "../addresses.js";
import type { Config } from "../config.js";

/** Where the host Caddy keeps certificates and keys. The same place its unit's XDG_DATA_HOME leads to. */
export function caddyStorage(config: Pick<Config, "dataDir">): string {
  return join(config.dataDir, "caddy", "data", "caddy");
}

/** The authority Caddy makes for network mode. Its private key is here too: never serve this directory. */
export function authorityDir(config: Pick<Config, "dataDir">): string {
  return join(caddyStorage(config), "pki", "authorities", "local");
}

export interface Authority {
  /** The public certificate that devices have to trust. */
  pem: string;
  /** SHA-256 of the certificate as `AB:CD:…`, the way browsers and openssl show it. */
  fingerprint: string;
  expires: Date;
}

/** What a client needs to know to trust this server, before or after it has signed in. */
export type ServerTrust =
  /** `none`: plain HTTP. `provided`: the owner's own certificate or proxy, which devices should trust already. */
  | { tls: "none" | "provided" }
  /** Caddy's own authority. The certificate is null until Caddy has made it. */
  | { tls: "private"; ca_pem: string | null; ca_sha256: string | null };

export function serverTrust(config: Config): ServerTrust {
  const { certificate, secure } = addressesOf(config);
  if (!certificate) return { tls: secure ? "provided" : "none" };
  const authority = readAuthority(config);
  return { tls: "private", ca_pem: authority?.pem ?? null, ca_sha256: authority?.fingerprint ?? null };
}

/** The authority's certificate, or null if Caddy has not made one yet or its certificates come from elsewhere. */
export function readAuthority(config: Pick<Config, "dataDir" | "networkHost" | "tls">): Authority | null {
  if (!config.networkHost || config.tls !== "internal") return null;
  let file: string;
  try {
    file = readFileSync(join(authorityDir(config), "root.crt"), "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
  const cert = new X509Certificate(file);
  return { pem: cert.toString(), fingerprint: cert.fingerprint256, expires: new Date(cert.validTo) };
}
