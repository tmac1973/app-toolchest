import type { Backend } from "@toolchest/shared/template";
import type { AgentConfig } from "../config.js";
import type { LogStore } from "../logs.js";
import { NoBackend } from "./none.js";
import { loadPocketBaseConfig, PocketBaseDriver } from "./pocketbase.js";
import { loadSqliteConfig, SqliteDriver } from "./sqlite.js";
import type { BackendDriver } from "./types.js";

/** The driver for the backend that the image's template.json names. */
export function createBackend(backend: Backend, config: AgentConfig, logs: LogStore, env: NodeJS.ProcessEnv): BackendDriver {
  switch (backend) {
    case "pocketbase":
      return new PocketBaseDriver(config, loadPocketBaseConfig(env), logs);
    case "none":
      return new NoBackend(config);
    case "sqlite":
      return new SqliteDriver(config, loadSqliteConfig(env), logs);
  }
}
