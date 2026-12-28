import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { canCancel, isActive, type JobView } from "../../jobs/service.js";
import { ToolError, type McpContext } from "../context.js";
import { jobOut } from "../format.js";
import { defineTool } from "../tool.js";

/** Most MCP clients give up on a call after 60 seconds; answer before that. */
export const MAX_WAIT_SEC = 40;

const jobArg = z.string().min(1).max(64).describe("The job_id another tool returned.");

/**
 * The result of a job that usually ends quickly, as if the tool had done the
 * work itself. If it takes longer, the job id, so the client can poll.
 */
export async function finished(ctx: McpContext, started: JobView): Promise<unknown> {
  const job = (await ctx.deps.jobs.wait(started.id, MAX_WAIT_SEC * 1000))!;
  if (job.status === "succeeded") return job.result;
  if (isActive(job.status)) {
    return {
      job_id: job.id,
      status: job.status,
      app: job.appName,
      next_step: "Still working. Call job_status with this job_id until status is succeeded, failed or cancelled.",
    };
  }
  throw new ToolError(job.error ?? `The job was ${job.status}.`);
}

/** The job, if this connection started it or has a grant for its app. */
function readable(ctx: McpContext, id: string): JobView {
  const job = ctx.deps.jobs.get(id);
  if (!job || (job.clientId !== ctx.clientId && !ctx.grants.apps.has(job.appName))) {
    throw new ToolError(`No job '${id}' that this connection may read.`);
  }
  return job;
}

export function registerJobTools(server: McpServer, ctx: McpContext): void {
  const { jobs } = ctx.deps;

  defineTool(
    server,
    ctx,
    "job_status",
    {
      title: "Job status",
      description:
        "Progress and outcome of a job started by apps_create, app_promote or another tool that returned a job_id. Waits up to wait_sec for the job to end, then returns: status (queued, running, succeeded, failed, cancelled), the current step, the result, and on failure the error and log tail. Call again while status is queued or running.",
      input: {
        job_id: jobArg,
        wait_sec: z.number().int().min(0).max(MAX_WAIT_SEC).default(20).describe("0 answers at once."),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ job_id, wait_sec }) => {
      readable(ctx, job_id);
      return jobOut((await jobs.wait(job_id, wait_sec * 1000))!);
    },
  );

  defineTool(
    server,
    ctx,
    "job_cancel",
    {
      title: "Cancel a job",
      description:
        "Stop a job this connection started. A waiting job ends at once. A running create is stopped and the app removed; a running promote is stopped and live stays as it was, unless live has already switched. Other running jobs finish by themselves. Stopping takes a moment: until then the job is still running, with cancel_requested true. Call job_status for the outcome.",
      input: { job_id: jobArg },
      annotations: { destructiveHint: true },
    },
    ({ job_id }) => {
      const job = readable(ctx, job_id);
      if (job.clientId !== ctx.clientId) {
        throw new ToolError("This connection did not start that job. The owner can cancel it in App Toolchest.");
      }
      if (isActive(job.status) && !canCancel(job)) {
        throw new ToolError(`A running ${job.type} cannot be cancelled. It ends by itself; call job_status.`);
      }
      return Promise.resolve(jobOut(jobs.cancel(job_id)!));
    },
  );
}
