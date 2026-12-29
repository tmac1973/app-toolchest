import { connect, type DetailedPeerCertificate } from "node:tls";
import type { Config } from "../config.js";

const TIMEOUT_MS = 5_000;

/**
 * The certificate the host Caddy uses for app sites right now, with its chain.
 * With `ca`, only one that authority signed is accepted.
 */
export function servedCertificate(config: Pick<Config, "networkHost" | "httpsPort">, ca?: string): Promise<DetailedPeerCertificate> {
  return new Promise((resolve, reject) => {
    // Any name under the host that is not the host itself gets the certificate apps have.
    const servername = `certificate-check.${config.networkHost}`;
    const trust = ca === undefined ? { rejectUnauthorized: false } : { ca };
    const socket = connect({ host: "127.0.0.1", port: config.httpsPort, servername, timeout: TIMEOUT_MS, ...trust }, () => {
      resolve(socket.getPeerCertificate(true));
      socket.destroy();
    });
    socket.once("timeout", () => socket.destroy(new Error("no answer")));
    socket.once("error", (err) => reject(new Error(`Could not check the certificate of the host Caddy: ${err.message}`, { cause: err })));
  });
}
