import { execFile } from "node:child_process";
import { promisify } from "node:util";

export const run = promisify(execFile);

/** Copy a file or directory with modes, times and links; shares blocks where the file system can. `to` must not exist. */
export async function copyTree(from: string, to: string): Promise<void> {
  await run("cp", ["-a", "--reflink=auto", "-T", "--", from, to]);
}
