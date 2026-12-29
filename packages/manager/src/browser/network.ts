import { createHash, X509Certificate } from "node:crypto";
import { connect, type DetailedPeerCertificate } from "node:tls";
import type { Config } from "../config.js";
import { readAuthority } from "../tls/authority.js";

const TIMEOUT_MS = 5_000;

/**
 * Chromium flags for network mode, or none without it. App sites are looked up
 * on this machine, whatever its DNS says, and the only certificates accepted
 * beyond the usual ones are those from our own authority: a page may load
 * scripts from other sites, and those must still prove who they are.
 */
export async function chromiumArgs(config: Config): Promise<string[]> {
  const host = config.networkHost;
  if (!host) return [];
  return [
    `--host-resolver-rules=MAP ${host} 127.0.0.1, MAP *.${host} 127.0.0.1`,
    `--ignore-certificate-errors-spki-list=${await issuerKeyHash(config, host)}`,
  ];
}

/**
 * Hash of the key that signed the certificate app sites have now. Chromium only
 * compares keys of certificates the server sends, and Caddy sends the site's
 * and the intermediate, not the root. The intermediate changes every few days,
 * and a site keeps its old chain until its own certificate is renewed, so this
 * asks Caddy instead of reading the file. The chain is checked against the root.
 */
async function issuerKeyHash(config: Config, host: string): Promise<string> {
  const authority = readAuthority(config);
  if (!authority) throw new Error("Caddy has not made its certificate authority yet. Try again in a moment.");
  const site = await new Promise<DetailedPeerCertificate>((resolve, reject) => {
    // Any name under the host that is not the host itself gets the certificate apps have.
    const socket = connect(
      { host: "127.0.0.1", port: config.httpsPort, servername: `certificate-check.${host}`, ca: authority.pem, timeout: TIMEOUT_MS },
      () => {
        resolve(socket.getPeerCertificate(true));
        socket.destroy();
      },
    );
    socket.once("timeout", () => socket.destroy(new Error("no answer")));
    socket.once("error", (err) => reject(new Error(`Could not check the certificate of the host Caddy: ${err.message}`, { cause: err })));
  });
  const key = new X509Certificate(site.issuerCertificate.raw).publicKey.export({ type: "spki", format: "der" });
  return createHash("sha256").update(key).digest("base64");
}
