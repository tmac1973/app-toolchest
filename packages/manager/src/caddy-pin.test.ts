import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { TemplateRegistry } from "./templates/registry.js";

const repoFile = (path: string) => readFileSync(fileURLToPath(new URL(`../../../${path}`, import.meta.url)), "utf8");

describe("deploy/caddy.pin", () => {
  const pin = Object.fromEntries(
    repoFile("deploy/caddy.pin")
      .split("\n")
      .filter((line) => /^[A-Z0-9_]+=/.test(line))
      .map((line) => line.split("=", 2) as [string, string]),
  );

  it("pins a version and a SHA-512 per architecture", () => {
    expect(pin.CADDY_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
    expect(pin.CADDY_SHA512_AMD64).toMatch(/^[0-9a-f]{128}$/);
    expect(pin.CADDY_SHA512_ARM64).toMatch(/^[0-9a-f]{128}$/);
  });

  it.each(new TemplateRegistry().list().map((t) => t.id))("matches the Caddy in the %s template image", (id) => {
    const containerfile = repoFile(`templates/${id}/image/Containerfile`);
    expect(containerfile).toContain(`FROM docker.io/library/caddy:${pin.CADDY_VERSION} AS caddy`);
  });

  it("matches the Caddy in the exported static image", () => {
    expect(repoFile("templates/static/export/Containerfile")).toContain(`FROM docker.io/library/caddy:${pin.CADDY_VERSION}\n`);
  });
});
