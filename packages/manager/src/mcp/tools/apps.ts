import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { DEFAULT_TEMPLATE } from "../../apps/service.js";
import { createGitToken } from "../../git/tokens.js";
import { addAppGrant } from "../../oauth/grants.js";
import { requireApp, requireCreate, type McpContext } from "../context.js";
import { defineTool } from "../tool.js";

const CREATE_WAIT_MS = 150_000;
const appArg = z.string().describe("App name, as returned by apps_list or apps_create.");

export function registerAppTools(server: McpServer, ctx: McpContext): void {
  const { apps, releases, config } = ctx.deps;

  defineTool(
    server,
    ctx,
    "apps_list",
    {
      title: "List apps",
      description:
        "List the App Toolchest apps this connection may use, with status, preview and live URLs, and the commits each serves.",
      input: {},
      annotations: { readOnlyHint: true },
    },
    () =>
      Promise.resolve({
        canCreateApps: ctx.grants.createApps,
        apps: apps
          .list()
          .filter((a) => ctx.grants.apps.has(a.name))
          .map((a) => ({
            name: a.name,
            status: a.status,
            previewUrl: a.urls.preview,
            liveUrl: a.urls.live,
            previewCommit: a.previewCommit,
            liveCommit: a.liveCommit,
          })),
      }),
  );

  defineTool(
    server,
    ctx,
    "apps_create",
    {
      title: "Create app",
      description:
        "Create a new web app from the web-pocketbase template (Vite + TypeScript + PocketBase). Waits until it is running. Next, call app_connect to clone it.",
      input: {
        name: z
          .string()
          .describe(
            "3–32 chars: lowercase letters, digits and dashes, starting with a letter. Used in the URL, e.g. my-game.",
          ),
      },
    },
    async ({ name }) => {
      requireCreate(ctx);
      const { ready } = await apps.create(name, ctx.actor, DEFAULT_TEMPLATE);
      addAppGrant(ctx.deps.db, ctx.clientId, name);
      ctx.grants.apps.add(name);
      const finished = await Promise.race([
        ready.then(() => "ready" as const),
        new Promise<"waiting">((r) => setTimeout(() => r("waiting"), CREATE_WAIT_MS)),
      ]);
      const view = apps.get(name)!;
      return {
        name,
        status: view.status,
        previewUrl: view.urls.preview,
        liveUrl: view.urls.live,
        next_step:
          finished === "ready"
            ? `Call app_connect with app "${name}" to get a clone command, then read AGENTS.md in the clone.`
            : `The app is still being set up. Call app_status with app "${name}" until status is "running", then app_connect.`,
      };
    },
  );

  defineTool(
    server,
    ctx,
    "app_status",
    {
      title: "App status",
      description:
        "Status of one app: container and process states, the commit on preview, the commit on live, and the last promotion.",
      input: { app: appArg },
      annotations: { readOnlyHint: true },
    },
    async ({ app }) => {
      requireApp(ctx, app);
      const view = apps.get(app);
      if (!view) return { app, status: "missing", detail: "The app no longer exists." };
      let agent: unknown = null;
      if (view.status === "running") {
        try {
          const s = await apps.agent(app).status();
          agent = {
            processes: Object.fromEntries(s.processes.map((p) => [p.name, p.state])),
            currentJob: s.currentJob ? { type: s.currentJob.type, status: s.currentJob.status } : null,
            lastJob: s.lastJob
              ? { type: s.lastJob.type, status: s.lastJob.status, error: s.lastJob.error }
              : null,
          };
        } catch (err) {
          agent = { error: (err as Error).message };
        }
      }
      const last = releases.list(app, 1)[0];
      return {
        app,
        status: view.status,
        statusDetail: view.statusDetail,
        previewUrl: view.urls.preview,
        liveUrl: view.urls.live,
        previewCommit: view.previewCommit,
        liveCommit: view.liveCommit,
        lastPromotion: last ? { id: last.id, commit: last.commit, status: last.status } : null,
        container: agent,
      };
    },
  );

  defineTool(
    server,
    ctx,
    "app_connect",
    {
      title: "Connect to app repo",
      description:
        "Get a git URL and token for an app's repository, plus the exact command to clone it. Pushing to main updates the preview. Call once per working copy.",
      input: { app: appArg },
    },
    ({ app }) => {
      requireApp(ctx, app);
      if (!apps.get(app)) throw new Error(`App "${app}" no longer exists.`);
      const { token } = createGitToken(ctx.deps.db, app, { kind: "oauth", clientId: ctx.clientId });
      const gitUrl = `${config.publicUrl}/git/${app}.git`;
      const authedUrl = gitUrl.replace("://", `://toolchest:${token}@`);
      return Promise.resolve({
        app,
        git_url: gitUrl,
        username: "toolchest",
        token,
        remote_name: "toolchest",
        clone_command: `git -c credential.helper= clone -o toolchest ${authedUrl} ${app}`,
        add_remote_command: `git remote add toolchest ${authedUrl}`,
        agents_md_resource: `toolchest://apps/${app}/AGENTS.md`,
        notes: [
          "Run clone_command in an empty directory (or add_remote_command in an existing clone).",
          "The token lives only in that clone's remote URL. Do not print it, commit it or store it anywhere else.",
          "Read AGENTS.md in the clone first: it explains the stack, the rules and the loop.",
          "Push with: git push toolchest main",
        ],
      });
    },
  );
}
