import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { isIPv4 } from "node:net";
import { join } from "node:path";

const openssl = (...args: string[]) => execFileSync("openssl", args, { stdio: ["ignore", "pipe", "ignore"] });
const newKey = ["-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes"];

export interface TestAuthority {
  /** The public certificate, as text. */
  pem: string;
  /** Sign a certificate for these names, valid for 90 days. Returns both files' texts. */
  issue(...names: string[]): { cert: string; key: string };
}

/** An authority of the kind an office has, with its files under `dir`. */
export function testAuthority(dir: string): TestAuthority {
  mkdirSync(dir, { recursive: true });
  const at = (name: string) => join(dir, name);
  openssl("req", "-x509", ...newKey, "-keyout", at("ca.key"), "-out", at("ca.crt"), "-subj", "/CN=Office CA", "-days", "365");
  return {
    pem: readFileSync(at("ca.crt"), "utf8"),
    issue: (...names) => {
      openssl("req", ...newKey, "-keyout", at("leaf.key"), "-out", at("leaf.csr"), "-subj", "/CN=server");
      writeFileSync(at("leaf.ext"), `subjectAltName=${names.map((n) => `${isIPv4(n) ? "IP" : "DNS"}:${n}`).join(",")}\n`);
      openssl("x509", "-req", "-in", at("leaf.csr"), "-CA", at("ca.crt"), "-CAkey", at("ca.key"), "-CAcreateserial", "-days", "90", "-extfile", at("leaf.ext"), "-out", at("leaf.crt"));
      return { cert: readFileSync(at("leaf.crt"), "utf8"), key: readFileSync(at("leaf.key"), "utf8") };
    },
  };
}
