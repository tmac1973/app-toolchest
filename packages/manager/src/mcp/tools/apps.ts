import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { addressesOf } from "../../addresses.js";
import { DEFAULT_TEMPLATE } from "../../apps/service.js";
import { gitCommands } from "../../git/commands.js";
import { createGitToken, revokeGitTokensForClient } from "../../git/tokens.js";
import { startCreate } from "../../jobs/operations.js";
import { addAppGrant } from "../../oauth/grants.js";
import { serverTrust } from "../../tls/authority.js";
import { requireApp, requireCreate, ToolError, type McpContext } from "../context.js";
import { defineTool } from "../tool.js";
import { appArg } from "./runtime.js";

export function registerAppTools(server: McpServer, ctx: McpContext): void {
  const { apps, releases, config, templates, repos } = ctx.deps;

  defineTool(
    server,
    ctx,
    "apps_list",
    {
      title: "List apps",
      description:
        "List the App Toolchest apps this connection may use, with status, preview and live URLs, and the commits each serves. app_id stays with an app; a later app with the same name has another one.",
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
            app_id: a.id,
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
        `Create a new web app from a template. ${templates.list().map((t) => `${t.id}: ${t.stack}`).join(" ")} Returns a job_id at once; setting the app up takes up to a few minutes. Call job_status until the job has succeeded, then app_connect to clone the app. If it fails, the app is removed again and the name is free. To bring an existing project with its git history, pass empty: true and read template_guide.`,
      input: {
        name: z
          .string()
          .describe(
            "3–32 chars: lowercase letters, digits and dashes, starting with a letter. Used in the URL, e.g. my-game.",
          ),
        template: z.string().max(64).default(DEFAULT_TEMPLATE).describe("Template id from templates_list."),
        empty: z
          .boolean()
          .default(false)
          .describe("Create the app without starter code, so the first push can bring an existing project with any history."),
        request_id: z
          .string()
          .min(1)
          .max(100)
          .optional()
          .describe("Optional. An id of your own for this request, new for each app. If the answer gets lost, apps_lookup finds the app by it."),
      },
    },
    async ({ name, template, empty, request_id }) => {
      requireCreate(ctx);
      let id = "";
      const job = await startCreate(ctx.deps, { actor: ctx.actor, clientId: ctx.clientId }, name, {
        template,
        empty,
        request: request_id === undefined ? undefined : { clientId: ctx.clientId, id: request_id },
        onReserved: (app) => {
          id = app.id;
          addAppGrant(ctx.deps.db, ctx.clientId, name);
        },
      });
      return {
        job_id: job.id,
        status: job.status,
        app: name,
        app_id: id,
        next_step: "Call job_status with this job_id until status is succeeded, failed or cancelled.",
      };
    },
  );

  defineTool(
    server,
    ctx,
    "templates_list",
    {
      title: "List templates",
      description: "The templates apps_create can use, with the stack of each and its backend: what stores the app's data, or none. supports_empty true means that apps_create can make an app without starter code from it, for an existing project.",
      input: {},
      annotations: { readOnlyHint: true },
    },
    () =>
      Promise.resolve({
        templates: templates.list().map((t) => ({
          id: t.id,
          title: t.title,
          description: t.description,
          stack: t.stack,
          backend: t.backend,
          version: t.version,
          supports_empty: true,
        })),
      }),
  );

  defineTool(
    server,
    ctx,
    "template_guide",
    {
      title: "Guide for existing projects",
      description:
        "How to change an existing project so that it runs on a template: a checklist, followed by the template's AGENTS.md with its stack and rules. Read it before the first push to an app created with empty: true.",
      input: { template: z.string().max(64).describe("Template id from templates_list.") },
      annotations: { readOnlyHint: true },
    },
    ({ template }) => {
      const t = templates.list().find((x) => x.id === template);
      if (!t) throw new ToolError(`Unknown template "${template}". Available: ${templates.list().map((x) => x.id).join(", ")}.`);
      const [adapt, agents] = [t.adaptFile, join(t.starterDir, "AGENTS.md")].map((file) => readFileSync(file, "utf8").trim());
      return Promise.resolve(`${adapt}\n\n---\n\nThe rest is AGENTS.md of the ${t.id} template.\n\n${agents}\n`);
    },
  );

  defineTool(
    server,
    ctx,
    "app_status",
    {
      title: "App status",
      description:
        "Status of one app: its template and backend, container and process states, the commit on preview, the commit on live, and the last promotion. split_data true means that preview and live have separate data, so a push cannot change live data; false means they share it; null means the app is not running, so it is unknown.",
      input: { app: appArg },
      annotations: { readOnlyHint: true },
    },
    async ({ app }) => {
      requireApp(ctx, app);
      const view = apps.get(app);
      if (!view) return { app, status: "missing", detail: "The app no longer exists." };
      let agent: unknown = null;
      let splitData: boolean | null = null;
      if (view.status === "running") {
        try {
          const s = await apps.agent(app).status();
          splitData = s.features.includes("split-data");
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
        app_id: view.id,
        template: view.template,
        templateVersion: view.templateVersion,
        backend: view.backend,
        split_data: splitData,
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
        "Get a git URL and token for an app's repository, plus the exact command to clone it, or, for an app that is still empty, to add it as a remote to your project. If the server signs its own certificates, the answer includes ca_pem, which git needs as a file. Pushing to main updates the preview. Call once per working copy.",
      input: {
        app: appArg,
        replace: z
          .boolean()
          .default(false)
          .describe("Revoke the tokens this connection got earlier for this app. Older working copies then stop working."),
      },
    },
    async ({ app, replace }) => {
      requireApp(ctx, app);
      const view = apps.get(app);
      if (!view) throw new ToolError(`App "${app}" no longer exists.`);
      const empty = await repos.isEmpty(app);
      if (replace) revokeGitTokensForClient(ctx.deps.db, ctx.clientId, app);
      const { token } = createGitToken(ctx.deps.db, app, { kind: "oauth", clientId: ctx.clientId });
      const commands = gitCommands(config, app, token);
      const trust = serverTrust(config);
      // This connection is encrypted and checked already, so unlike in /api/info the certificate can be believed.
      const certificate = commands.caFile && trust.tls === "private" ? { ca_pem: trust.ca_pem, ca_file: commands.caFile } : null;
      const trustNotes = certificate
        ? [
            `First save ca_pem as the file ${certificate.ca_file}, in your home directory and outside any repository. The commands make git trust it for this server only. If git reports a certificate problem, that file is missing or old: never turn certificate checks off.`,
          ]
        : [];
      return {
        app,
        git_url: addressesOf(config).git(app),
        username: "toolchest",
        token,
        remote_name: "toolchest",
        ...(empty ? {} : { clone_command: commands.clone }),
        add_remote_command: commands.addRemote,
        ...certificate,
        agents_md_resource: `toolchest://apps/${app}/AGENTS.md`,
        notes: empty
          ? [
              ...trustNotes,
              `This app has no code yet. Before you push, read template_guide with template "${view.template}" and change the project to fit.`,
              "Run add_remote_command in the project's git repository (git init first if it has none).",
              "The token lives only in that repository's remote URL. Do not print it, commit it or store it anywhere else.",
              "The whole history of the branch is pushed. Check that it holds no secrets.",
              "Push with: git push toolchest HEAD:main. The first push may have any history; force pushes are refused after that.",
            ]
          : [
              ...trustNotes,
              "Run clone_command in an empty directory (or add_remote_command in an existing clone).",
              "The token lives only in that clone's remote URL. Do not print it, commit it or store it anywhere else.",
              "Read AGENTS.md in the clone first: it explains the stack, the rules and the loop.",
              "Push with: git push toolchest main",
            ],
      };
    },
  );
}
