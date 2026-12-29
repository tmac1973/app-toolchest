import { addressesOf } from "../addresses.js";
import type { Config } from "../config.js";

export interface GitCommands {
  clone: string;
  addRemote: string;
  /** Where these commands expect the certificate of this server's authority. Null if git needs none. */
  caFile: string | null;
}

/**
 * Commands that connect a working copy to an app. With Caddy's own authority
 * they also tell git to trust it, for this server only and in that working copy
 * only, so later pushes work too. git itself expands the `~`, on every system.
 */
export function gitCommands(config: Config, app: string, token: string): GitCommands {
  const addresses = addressesOf(config);
  const { base, certificate } = addresses;
  const url = addresses.git(app).replace("://", `://toolchest:${token}@`);
  const caFile = certificate ? `~/.app-toolchest/${config.networkHost}.crt` : null;
  const setting = `http.${base}.sslCAInfo`;
  return {
    clone: `git -c credential.helper= clone ${caFile ? `-c ${setting}=${caFile} ` : ""}-o toolchest ${url} ${app}`,
    addRemote: `git remote add toolchest ${url}${caFile ? ` && git config ${setting} "${caFile}"` : ""}`,
    caFile,
  };
}
