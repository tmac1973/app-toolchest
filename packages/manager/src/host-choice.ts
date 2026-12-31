import type { HostCandidate } from "./host-detect.js";

export interface HostChoice {
  chosen: HostCandidate | { kind: "current"; host: string; caveat: string };
  /** What to tell the owner. */
  text: string;
}

/**
 * What `--network auto` settles on: the host in use while it is still one of
 * those found, since another one would sign everyone out, or else the best.
 */
export function chooseHost(found: HostCandidate[], current?: string): HostChoice {
  const chosen = found.find((c) => c.host === current) ?? found[0];
  if (!chosen) {
    throw new Error("Found no name or address that other devices could reach this machine at. Is it connected to a network? Give one with --network HOST.");
  }
  const others = found.filter((c) => c !== chosen);
  const lines = [`Other devices will use ${chosen.host}.`, `  ${chosen.caveat}`];
  if (chosen.host === current) lines.push("  It is the one already in use.");
  if (others.length > 0) {
    lines.push("", "Also possible:", ...others.map((c) => `  --network ${c.host}\n      ${c.caveat}`));
  }
  return { chosen, text: lines.join("\n") };
}
