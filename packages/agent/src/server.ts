import { timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import {
  ActivateRequest,
  BackupRequest,
  BuildRequest,
  LogsQuery,
  RecordsQuery,
  RestartRequest,
  RestoreRequest,
  SyncRequest,
  type BackupsResponse,
  type JobAccepted,
  type LogsResponse,
} from "@toolchest/shared/agent-api";
import type { z } from "zod";
import type { Agent } from "./agent.js";
import { QueueFull } from "./jobs.js";
import { migrationStatus } from "./migrations.js";
import { PocketBaseError } from "./pocketbase.js";

const MAX_BODY = 64 * 1024;

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

function send(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text) });
  res.end(text);
}

function authorized(req: IncomingMessage, token: string): boolean {
  const header = req.headers.authorization ?? "";
  const expected = Buffer.from(`Bearer ${token}`);
  const given = Buffer.from(header);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) throw new HttpError(413, "request body too large");
    chunks.push(chunk as Buffer);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpError(400, "body is not valid JSON");
  }
}

function parse<S extends z.ZodType>(schema: S, value: unknown): z.infer<S> {
  const result = schema.safeParse(value);
  if (!result.success) {
    const detail = result.error.issues.map((i) => `${i.path.join(".") || "(body)"}: ${i.message}`).join("; ");
    throw new HttpError(400, detail);
  }
  return result.data;
}

/** The agent's control API. Every route needs `Authorization: Bearer <TC_AGENT_TOKEN>`. */
export function createAgentServer(agent: Agent): Server {
  return createServer((req, res) => {
    void handle(agent, req, res).catch((err: unknown) => {
      if (err instanceof HttpError) return send(res, err.status, { error: err.message });
      if (err instanceof QueueFull) return send(res, 429, { error: err.message });
      if (err instanceof PocketBaseError) return send(res, 502, { error: err.message });
      agent.logs.append("agent", "stderr", `control API error: ${(err as Error).message}`);
      send(res, 500, { error: (err as Error).message });
    });
  });
}

async function handle(agent: Agent, req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (!authorized(req, agent.config.token)) return send(res, 401, { error: "unauthorized" });

  const url = new URL(req.url ?? "/", "http://agent");
  const query = Object.fromEntries(url.searchParams);
  const route = `${req.method} ${url.pathname}`;
  const accepted = (jobId: string): void => send(res, 202, { jobId } satisfies JobAccepted);

  switch (route) {
    case "GET /status":
      return send(res, 200, await agent.status());

    case "POST /sync": {
      const body = parse(SyncRequest, await readJson(req));
      return accepted(agent.enqueueSync(body.commit).id);
    }
    case "POST /build": {
      const body = parse(BuildRequest, await readJson(req));
      return accepted(agent.enqueueBuild(body.commit, body.keep, body.activate).id);
    }
    case "POST /activate": {
      const body = parse(ActivateRequest, await readJson(req));
      return accepted(agent.enqueueActivate(body.commit, body.keep).id);
    }
    case "POST /restart": {
      const body = parse(RestartRequest, await readJson(req));
      await agent.restart(body.process);
      return send(res, 200, await agent.status());
    }

    case "GET /logs": {
      const q = parse(LogsQuery, query);
      return send(res, 200, { lines: agent.logs.query(q) } satisfies LogsResponse);
    }

    case "POST /backup": {
      const body = parse(BackupRequest, await readJson(req));
      return accepted(agent.enqueueBackup(body.reason).id);
    }
    case "GET /backups":
      return send(res, 200, { backups: await agent.pb.listBackups() } satisfies BackupsResponse);
    case "POST /restore": {
      const body = parse(RestoreRequest, await readJson(req));
      return accepted(agent.enqueueRestore(body.name).id);
    }

    case "GET /pb/collections":
      return send(res, 200, await agent.pb.listCollections());
    case "GET /pb/records":
      return send(res, 200, await agent.pb.listRecords(parse(RecordsQuery, query)));
    case "GET /pb/migrations":
      return send(res, 200, await migrationStatus(agent.config.srcDir, agent.config.pbData));
  }

  const jobMatch = /^(?:GET \/jobs\/([0-9a-f-]{36})|POST \/jobs\/([0-9a-f-]{36})\/cancel)$/.exec(route);
  if (jobMatch) {
    const job = jobMatch[1] ? agent.jobs.get(jobMatch[1]) : agent.jobs.cancel(jobMatch[2]!);
    return job ? send(res, 200, job) : send(res, 404, { error: "unknown job" });
  }

  send(res, 404, { error: `no route ${route}` });
}
