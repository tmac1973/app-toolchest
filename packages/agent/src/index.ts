import { Agent } from "./agent.js";
import { loadAgentConfig } from "./config.js";
import { echoToStdout, LogStore } from "./logs.js";
import { PocketBaseClient } from "./pocketbase.js";
import { createAgentServer } from "./server.js";

export { Agent } from "./agent.js";
export { createAgentServer } from "./server.js";

/** Container entrypoint (under tini): boot processes, serve the control API, stop cleanly on SIGTERM. */
export async function main(): Promise<void> {
  const config = loadAgentConfig();
  const logs = new LogStore(5000, config.echo ? echoToStdout : null);
  const pb = new PocketBaseClient(`http://${config.pbHttp}`, config.pbSuperuserEmail, config.pbSuperuserPassword);
  const agent = new Agent(config, logs, pb);

  const server = createAgentServer(agent);
  await new Promise<void>((resolve) => server.listen(config.port, "0.0.0.0", resolve));
  logs.append("agent", "stdout", `control API listening on :${config.port}`);

  let stopping = false;
  const shutdown = async (signal: string) => {
    if (stopping) return;
    stopping = true;
    logs.append("agent", "stdout", `${signal} received; stopping processes`);
    server.close();
    server.closeAllConnections();
    await agent.shutdown();
    process.exit(0);
  };
  process.once("SIGTERM", () => void shutdown("SIGTERM"));
  process.once("SIGINT", () => void shutdown("SIGINT"));

  await agent.boot();
}

if (import.meta.main) {
  main().catch((err: unknown) => {
    console.error("[agent] fatal:", err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
