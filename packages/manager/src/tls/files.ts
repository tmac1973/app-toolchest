import { createHash, createPrivateKey, X509Certificate, type KeyObject } from "node:crypto";
import { readFileSync } from "node:fs";
import { isIP } from "node:net";
import type { Config } from "../config.js";

export interface CertificateFiles {
  certFile: string;
  keyFile: string;
  /** The network host. The certificate has to cover it, and with `wildcard` every name under it. */
  host: string;
  /** Whether apps have names under the host. They don't with a port for each. */
  wildcard: boolean;
}

export interface CheckedCertificate {
  /** SHA-256 of the server's own certificate, as `AB:CD:…`. */
  fingerprint: string;
  expires: Date;
  /** Changes whenever either file does, also when only the chain is new. */
  contents: string;
}

/** The files an owner supplied, or null when Caddy or a proxy takes care of certificates. */
export function certificateFiles(
  config: Pick<Config, "tls" | "tlsCert" | "tlsKey" | "networkHost" | "appAddresses">,
): CertificateFiles | null {
  const { tls, tlsCert, tlsKey, networkHost } = config;
  return tls === "files" && tlsCert && tlsKey && networkHost
    ? { certFile: tlsCert, keyFile: tlsKey, host: networkHost, wildcard: config.appAddresses === "subdomain" }
    : null;
}

function read(file: string, what: string): string {
  try {
    return readFileSync(file, "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    const why = code === "ENOENT" ? "does not exist" : code === "EACCES" ? "can't be read by this user" : `can't be read (${code})`;
    throw new Error(`The ${what} ${file} ${why}.`, { cause: err });
  }
}

const day = (d: Date) => d.toISOString().slice(0, 10);

/** Whether browsers would accept these files for the host and its apps today. Throws an error that says what is wrong. */
export function checkCertificateFiles({ certFile, keyFile, host, wildcard }: CertificateFiles, now = new Date()): CheckedCertificate {
  const certText = read(certFile, "certificate");
  const keyText = read(keyFile, "key");

  let cert: X509Certificate;
  try {
    // Reads the first one, which is the server's own in a file with a chain.
    cert = new X509Certificate(certText);
  } catch (err) {
    throw new Error(`${certFile} is not a certificate in PEM format.`, { cause: err });
  }
  let key: KeyObject;
  try {
    key = createPrivateKey(keyText);
  } catch (err) {
    const why = keyText.includes("ENCRYPTED") ? "is protected with a password, which Caddy can't enter" : "is not a private key in PEM format";
    throw new Error(`${keyFile} ${why}.`, { cause: err });
  }
  if (!cert.checkPrivateKey(key)) {
    throw new Error(`The key ${keyFile} does not belong to the first certificate in ${certFile}. The server's own certificate has to come first.`);
  }
  if (now < cert.validFromDate) throw new Error(`The certificate ${certFile} is not valid before ${day(cert.validFromDate)}.`);
  if (now > cert.validToDate) throw new Error(`The certificate ${certFile} expired on ${day(cert.validToDate)}.`);
  // Any name does for the wildcard, as long as nobody would put it into a certificate by itself.
  const names = { [host]: host, ...(wildcard ? { [`*.${host}`]: `certificate-check.${host}` } : {}) };
  const covers = (name: string) => (isIP(name) ? cert.checkIP(name) : cert.checkHost(name, { subject: "never" }));
  const missing = Object.entries(names).filter(([, name]) => !covers(name));
  if (missing.length > 0) {
    throw new Error(`The certificate ${certFile} does not cover ${missing.map(([shown]) => shown).join(" and ")}. It is for: ${cert.subjectAltName ?? "no names"}.`);
  }
  return {
    fingerprint: cert.fingerprint256,
    expires: cert.validToDate,
    contents: createHash("sha256").update(certText).update("\0").update(keyText).digest("hex"),
  };
}
