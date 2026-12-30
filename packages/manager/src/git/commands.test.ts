import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { loadConfig } from "../config.js";
import { gitCommands } from "./commands.js";

const at = (env: Record<string, string>) => gitCommands(loadConfig({ env, configFile: "/nonexistent.toml" }), "notes", "tcg_x");

it("keeps the commands plain where git needs no certificate", () => {
  expect(at({})).toEqual({
    clone: "git -c credential.helper= clone -o toolchest http://toolchest:tcg_x@localhost:8080/git/notes.git notes",
    addRemote: "git remote add toolchest http://toolchest:tcg_x@localhost:8080/git/notes.git",
    caFile: null,
  });
  expect(at({ TC_NETWORK_HOST: "box.lan", TC_TLS: "files", TC_TLS_CERT: "/c", TC_TLS_KEY: "/k" }).caFile).toBeNull();
});

it("tells git which certificate to trust, for this server and this working copy only", () => {
  const { clone, addRemote, caFile } = at({ TC_NETWORK_HOST: "box.lan" });
  expect(caFile).toBe("~/.app-toolchest/box.lan.crt");
  expect(clone).toContain(" clone -c http.https://box.lan:8443.sslCAInfo=~/.app-toolchest/box.lan.crt -o toolchest https://");
  expect(clone + addRemote).not.toMatch(/sslVerify|--global/);

  // As git understands it: other servers are not affected, and `~` is the home directory.
  const repo = mkdtempSync(join(tmpdir(), "tc-cmd-"));
  try {
    const env = { ...process.env, HOME: "/home/someone", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" };
    execFileSync("sh", ["-c", `git init -q && ${addRemote}`], { cwd: repo, env });
    const file = (url: string) => execFileSync("git", ["config", "--type=path", "--get-urlmatch", "http.sslCAInfo", url], { cwd: repo, env }).toString().trim();
    expect(file("https://box.lan:8443/git/notes.git")).toBe("/home/someone/.app-toolchest/box.lan.crt");
    expect(execFileSync("sh", ["-c", "git config --get-urlmatch http.sslCAInfo https://github.com/x || echo none"], { cwd: repo, env }).toString().trim()).toBe("none");
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});
