import type { Config } from "../config.js";
import { PodmanRuntime } from "./podman/podman-runtime.js";
import type { ContainerRuntime } from "./types.js";

export * from "./types.js";

/** The container runtime for this install. Podman is the only MVP backend. */
export function createRuntime(config: Pick<Config, "podmanSocket">): ContainerRuntime & { close(): Promise<void> } {
  return new PodmanRuntime(config.podmanSocket);
}
