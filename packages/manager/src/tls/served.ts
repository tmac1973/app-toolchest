import { isIP } from "node:net";
import { checkServerIdentity, connect, type ConnectionOptions, type DetailedPeerCertificate } from "node:tls";
import type { Config } from "../config.js";

const TIMEOUT_MS = 5_000;

/**
 * The certificate the host Caddy uses for app sites right now, with its chain.
 * With `ca`, only one that authority signed is accepted.
 */
export function servedCertificate(
  config: Pick<Config, "networkHost" | "httpsPort" | "appAddresses">,
  ca?: string,
): Promise<DetailedPeerCertificate> {
  return new Promise((resolve, reject) => {
    const host = config.networkHost!;
    // With a port per app, apps use the host's own certificate. Otherwise any
    // name under the host that is not the host itself gets the one they have.
    const name = config.appAddresses === "port" ? host : `certificate-check.${host}`;
    const trust: ConnectionOptions =
      ca === undefined ? { rejectUnauthorized: false } : { ca, checkServerIdentity: (_, cert) => checkServerIdentity(name, cert) };
    // An address is never sent as a server name.
    const options: ConnectionOptions = { host: "127.0.0.1", port: config.httpsPort, timeout: TIMEOUT_MS, ...trust };
    if (!isIP(name)) options.servername = name;
    const socket = connect(options, () => {
      resolve(socket.getPeerCertificate(true));
      socket.destroy();
    });
    socket.once("timeout", () => socket.destroy(new Error("no answer")));
    socket.once("error", (err) => reject(new Error(`Could not check the certificate of the host Caddy: ${err.message}`, { cause: err })));
  });
}
