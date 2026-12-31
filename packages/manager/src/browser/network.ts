import { createHash, X509Certificate } from "node:crypto";
import { isIP } from "node:net";
import type { Config } from "../config.js";
import { readAuthority } from "../tls/authority.js";
import { servedCertificate } from "../tls/served.js";

/**
 * Chromium flags for network mode, or none without it. App sites are looked up
 * on this machine, whatever its DNS says, and the only certificates accepted
 * beyond the usual ones are our own: a page may load scripts from other sites,
 * and those must still prove who they are. Behind the owner's proxy the
 * browser goes the way every visitor does, with nothing special allowed.
 */
export async function chromiumArgs(config: Config): Promise<string[]> {
  const host = config.networkHost;
  if (!host || config.tls === "proxy") return [];
  return [
    // An address is used as it is, so that Caddy picks the certificate for it.
    ...(isIP(host) ? [] : [`--host-resolver-rules=MAP ${host} 127.0.0.1, MAP *.${host} 127.0.0.1`]),
    `--ignore-certificate-errors-spki-list=${await acceptedKey(config)}`,
  ];
}

/**
 * Hash of the key to accept. Chromium only compares keys of certificates the
 * server sends. For a supplied certificate that is its own key. From our own
 * authority Caddy sends the site's and the intermediate, not the root. The
 * intermediate changes every few days, and a site keeps its old chain until
 * its own certificate is renewed, so this asks Caddy instead of reading the
 * file. The chain is checked against the root.
 */
async function acceptedKey(config: Config): Promise<string> {
  if (config.tls === "files") return keyHash((await servedCertificate(config)).raw);
  const authority = readAuthority(config);
  if (!authority) throw new Error("Caddy has not made its certificate authority yet. Try again in a moment.");
  return keyHash((await servedCertificate(config, authority.pem)).issuerCertificate.raw);
}

function keyHash(certificate: Buffer): string {
  const key = new X509Certificate(certificate).publicKey.export({ type: "spki", format: "der" });
  return createHash("sha256").update(key).digest("base64");
}
