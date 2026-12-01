import { createHash } from "node:crypto";
import { readdir, readFile, rename, rm, symlink, readlink, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";

/** Hash a file's content, or null if it does not exist. */
export async function hashFile(path: string): Promise<string | null> {
  try {
    return createHash("sha256").update(await readFile(path)).digest("hex");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

/** Hash names and contents of every file under the given dirs (missing dirs hash as empty). */
export async function hashTrees(dirs: string[]): Promise<string> {
  const h = createHash("sha256");
  for (const dir of dirs) {
    let entries: string[];
    try {
      entries = (await readdir(dir, { recursive: true })).sort();
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw err;
    }
    for (const rel of entries) {
      const content = await readFile(join(dir, rel)).catch((err: NodeJS.ErrnoException) => {
        if (err.code === "EISDIR") return null;
        throw err;
      });
      if (content === null) continue;
      h.update(`${dir}\0${rel}\0`).update(content).update("\0");
    }
  }
  return h.digest("hex");
}

export async function readText(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

/** Write via a temp file + rename, so readers never see a partial file. */
export async function writeAtomic(path: string, content: string): Promise<void> {
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}`;
  await writeFile(tmp, content);
  await rename(tmp, path);
}

/** Point `link` at `target` atomically (temp symlink + rename over the old one). */
export async function swapSymlink(link: string, target: string): Promise<void> {
  const tmp = `${link}.tmp-${process.pid}-${Date.now()}`;
  await rm(tmp, { force: true });
  await symlink(target, tmp);
  await rename(tmp, link);
}

/** The last path segment a symlink points at, or null if it does not exist. */
export async function symlinkTargetName(link: string): Promise<string | null> {
  try {
    return basename(await readlink(link));
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "EINVAL") return null;
    throw err;
  }
}
