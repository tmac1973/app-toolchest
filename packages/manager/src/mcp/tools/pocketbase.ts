import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { DataTarget } from "@toolchest/shared/agent-api";
import { z } from "zod";
import type { AgentClient } from "../../apps/agent-client.js";
import { requireApp, runningAgent, ToolError, type McpContext } from "../context.js";
import { defineTool } from "../tool.js";
import { appArg } from "./runtime.js";

/** Pinned in templates/web-pocketbase/image/Containerfile. */
export const POCKETBASE_VERSION = "0.40.6";

/**
 * JS migration examples for the pinned PocketBase. They build on each other
 * (create `notes`, then add fields to it); the Podman test pushes them as-is.
 */
export const MIGRATION_EXAMPLES = {
  create_collection: {
    file: "pb_migrations/1767225600_create_notes.js",
    about: "A base collection whose records each user can only see and change themselves.",
    code: `migrate((app) => {
  const notes = new Collection({
    type: "base",
    name: "notes",
    listRule: "owner = @request.auth.id",
    viewRule: "owner = @request.auth.id",
    createRule: "@request.auth.id != '' && owner = @request.auth.id",
    updateRule: "owner = @request.auth.id",
    deleteRule: "owner = @request.auth.id",
    fields: [
      { type: "text", name: "title", required: true, max: 200 },
      { type: "relation", name: "owner", required: true, maxSelect: 1,
        collectionId: "_pb_users_auth_", cascadeDelete: true },
      { type: "autodate", name: "created", onCreate: true },
      { type: "autodate", name: "updated", onCreate: true, onUpdate: true },
    ],
  });
  app.save(notes);
}, (app) => {
  app.delete(app.findCollectionByNameOrId("notes"));
});
`,
  },
  add_field: {
    file: "pb_migrations/1767229200_notes_add_done_priority.js",
    about:
      "Add fields to an existing collection. Field classes: TextField, NumberField, BoolField, EmailField, URLField, DateField, AutodateField, SelectField, FileField, RelationField, JSONField, EditorField.",
    code: `migrate((app) => {
  const notes = app.findCollectionByNameOrId("notes");
  notes.fields.add(new BoolField({ name: "done" }));
  notes.fields.add(new NumberField({ name: "priority", min: 0, max: 5, onlyInt: true }));
  notes.fields.add(new SelectField({ name: "color", maxSelect: 1, values: ["red", "green", "blue"] }));
  app.save(notes);
}, (app) => {
  const notes = app.findCollectionByNameOrId("notes");
  notes.fields.removeByName("done");
  notes.fields.removeByName("priority");
  notes.fields.removeByName("color");
  app.save(notes);
});
`,
  },
  auth_rules: {
    file: "pb_migrations/1767232800_users_rules.js",
    about:
      "Change API rules on the built-in users auth collection. Rules: null = superusers only, \"\" = anyone, otherwise a filter such as \"id = @request.auth.id\". This lets signed-in users see each other (for example to show names) while only the owner may change their own record.",
    code: `migrate((app) => {
  const users = app.findCollectionByNameOrId("users");
  users.listRule = "@request.auth.id != ''";
  users.viewRule = "@request.auth.id != ''";
  users.createRule = "";
  users.updateRule = "id = @request.auth.id";
  users.deleteRule = "id = @request.auth.id";
  app.save(users);
}, (app) => {
  const users = app.findCollectionByNameOrId("users");
  users.listRule = "id = @request.auth.id";
  users.viewRule = "id = @request.auth.id";
  app.save(users);
});
`,
  },
} as const;

type MigrationKind = keyof typeof MIGRATION_EXAMPLES;
const migrationKinds = Object.keys(MIGRATION_EXAMPLES) as [MigrationKind, ...MigrationKind[]];

const targetArg = DataTarget.default("preview").describe("preview: what your last push runs on. live: the promoted app's data.");

const RULES = ["listRule", "viewRule", "createRule", "updateRule", "deleteRule"] as const;
const FIELD_NOISE = new Set(["id", "system", "presentable", "hidden"]);

/** PocketBase's collection list, reduced to what an agent needs to write code against it. */
export function shapeCollections(raw: unknown) {
  const items = (raw as { items?: unknown[] } | null)?.items ?? [];
  const all = items as Record<string, unknown>[];
  const user = all.filter((c) => c.system !== true);
  return {
    collections: user.map((c) => ({
      name: c.name,
      type: c.type,
      rules: Object.fromEntries(RULES.map((r) => [r, c[r] ?? null])),
      fields: ((c.fields as Record<string, unknown>[] | undefined) ?? [])
        .filter((f) => f.hidden !== true)
        .map((f) => {
          const options = Object.fromEntries(
            Object.entries(f).filter(
              ([k, v]) => !FIELD_NOISE.has(k) && !["name", "type", "required"].includes(k) && v !== "" && v !== 0 && v !== false && v !== null,
            ),
          );
          return {
            name: f.name,
            type: f.type,
            required: f.required === true,
            ...(Object.keys(options).length ? { options } : {}),
          };
        }),
      ...(Array.isArray(c.indexes) && c.indexes.length ? { indexes: c.indexes } : {}),
    })),
    systemCollectionsHidden: all.length - user.length,
  };
}

/** Part of the server instructions for connections that have these tools. */
export const POCKETBASE_HINT = "In an app with PocketBase, check the schema with pb_collections and data with pb_records.";

/** Whether the pb_* tools can be of use: a granted app has PocketBase, or the client may create one that does. */
export function mayUsePocketBase(ctx: McpContext): boolean {
  const { apps } = ctx.deps;
  return ctx.grants.createApps || [...ctx.grants.apps].some((name) => apps.get(name)?.backend === "pocketbase");
}

function pocketBaseAgent(ctx: McpContext, app: string): AgentClient {
  requireApp(ctx, app);
  const view = ctx.deps.apps.get(app);
  if (view && view.backend !== "pocketbase") {
    throw new ToolError(`App '${app}' does not use PocketBase (template ${view.template}, backend ${view.backend ?? "unknown"}). AGENTS.md in its repository explains how it stores data.`);
  }
  return runningAgent(ctx, app);
}

export function registerPocketBaseTools(server: McpServer, ctx: McpContext): void {
  defineTool(
    server,
    ctx,
    "pb_collections",
    {
      title: "PocketBase collections",
      description:
        "The PocketBase collections of the app's preview (or live) as they are now: name, type (base, auth, view), API rules, and fields with type, required flag and options. Use it to check that a migration did what you meant. System collections (_superusers and similar) are left out.",
      input: { app: appArg, target: targetArg },
      annotations: { readOnlyHint: true },
    },
    async ({ app, target }) => shapeCollections(await pocketBaseAgent(ctx, app).pbCollections(target)),
  );

  defineTool(
    server,
    ctx,
    "pb_records",
    {
      title: "PocketBase records",
      description:
        "Read records from a collection (read-only, with superuser access, so API rules do not apply). Use it to confirm that writes from the app landed. filter and sort use PocketBase syntax, e.g. filter `done = false && created > '2026-01-01'`, sort `-created`.",
      input: {
        app: appArg,
        target: targetArg,
        collection: z.string().regex(/^[A-Za-z0-9_]+$/, "collection names use letters, digits and _"),
        filter: z.string().max(2000).optional(),
        sort: z.string().max(200).optional(),
        page: z.number().int().min(1).default(1),
        per_page: z.number().int().min(1).max(100).default(30).describe("Records per page, at most 100."),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ app, target, collection, filter, sort, page, per_page }) =>
      pocketBaseAgent(ctx, app).pbRecords(
        {
          collection,
          page,
          perPage: per_page,
          ...(filter ? { filter } : {}),
          ...(sort ? { sort } : {}),
        },
        target,
      ),
  );

  defineTool(
    server,
    ctx,
    "pb_migrations",
    {
      title: "PocketBase migrations",
      description:
        "Migration files split into applied and pending: for preview those last pushed, for live those of the promoted commit. A file stays pending if PocketBase has not restarted since it arrived, or if it failed: then see app_sync_status and app_logs with source pocketbase.",
      input: { app: appArg, target: targetArg },
      annotations: { readOnlyHint: true },
    },
    async ({ app, target }) => pocketBaseAgent(ctx, app).pbMigrations(target),
  );

  defineTool(
    server,
    ctx,
    "pb_migration_example",
    {
      title: "PocketBase migration example",
      description: `A correct PocketBase ${POCKETBASE_VERSION} JS migration for a common change, to adapt and save locally in pb_migrations/. Kinds: create_collection (a collection with per-user rules), add_field (add fields to an existing collection), auth_rules (API rules on the users collection).`,
      input: { kind: z.enum(migrationKinds) },
      annotations: { readOnlyHint: true },
    },
    ({ kind }) => {
      const ex = MIGRATION_EXAMPLES[kind];
      return Promise.resolve(
        `${ex.about}\n\nSave as ${ex.file} (name: <unix timestamp>_<description>.js; use the current time so it sorts after existing files). The second function undoes the first.\n\n\`\`\`js\n${ex.code}\`\`\`\n\nCommit and push: the preview's PocketBase restarts and applies it. Then check with pb_migrations and pb_collections.`,
      );
    },
  );
}
