import { sql } from "drizzle-orm";
import { randomId } from "../crypto.js";
import { index, integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";

const createdAt = () =>
  integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .default(sql`(unixepoch('subsec') * 1000)`);

/** This server's own id. Exactly one row (id = 1), which the migration makes. */
export const server = sqliteTable("server", {
  id: integer("id").primaryKey(),
  serverId: text("server_id").notNull(),
});

/** The single owner account. Exactly one row (id = 1) once setup has run. */
export const admin = sqliteTable("admin", {
  id: integer("id").primaryKey(),
  username: text("username").notNull(),
  passwordHash: text("password_hash").notNull(),
  createdAt: createdAt(),
});

export const sessions = sqliteTable(
  "sessions",
  {
    /** SHA-256 of the session id; the raw id only lives in the cookie. */
    idHash: text("id_hash").primaryKey(),
    csrfToken: text("csrf_token").notNull(),
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
    lastSeenAt: integer("last_seen_at", { mode: "timestamp_ms" }).notNull(),
    createdAt: createdAt(),
  },
  (t) => [index("sessions_expires_at").on(t.expiresAt)],
);

export const appStatuses = ["creating", "running", "stopped", "error", "deleting", "upgrading"] as const;
export type AppStatus = (typeof appStatuses)[number];

export const apps = sqliteTable(
  "apps",
  {
    name: text("name").primaryKey(),
    status: text("status", { enum: appStatuses }).notNull(),
    statusDetail: text("status_detail"),
    template: text("template").notNull(),
    templateVersion: text("template_version").notNull(),
    previewPort: integer("preview_port").notNull().unique(),
    livePort: integer("live_port").notNull().unique(),
    agentPort: integer("agent_port").notNull().unique(),
    /** The HTTPS ports browsers use, with `appAddresses = "port"`. Kept if that is switched off. */
    publicPreviewPort: integer("public_preview_port").unique(),
    publicLivePort: integer("public_live_port").unique(),
    agentTokenHash: text("agent_token_hash").notNull(),
    agentTokenEnc: text("agent_token_enc").notNull(),
    pbSuperuserEmail: text("pb_superuser_email").notNull(),
    pbSuperuserPasswordEnc: text("pb_superuser_password_enc").notNull(),
    previewCommit: text("preview_commit"),
    liveCommit: text("live_commit"),
    /** Tells apart two apps that had the same name, one after the other. */
    appId: text("app_id").notNull().$defaultFn(randomId),
    /** The connection that made the app over MCP, and the id it chose for that request. */
    requestClientId: text("request_client_id"),
    requestId: text("request_id"),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("apps_app_id").on(t.appId), uniqueIndex("apps_request").on(t.requestClientId, t.requestId)],
);

/** Public ports of deleted apps. A browser still has the storage of the app that was there. */
export const retiredPorts = sqliteTable("retired_ports", {
  port: integer("port").primaryKey(),
  retiredAt: integer("retired_at", { mode: "timestamp_ms" }).notNull(),
});

export const oauthClients = sqliteTable("oauth_clients", {
  clientId: text("client_id").primaryKey(),
  clientSecretHash: text("client_secret_hash"),
  clientName: text("client_name"),
  /** JSON array of allowed redirect URIs. */
  redirectUris: text("redirect_uris", { mode: "json" }).$type<string[]>().notNull(),
  /** Full RFC 7591 client metadata as registered, JSON. */
  metadata: text("metadata", { mode: "json" }).$type<Record<string, unknown>>().notNull(),
  lastUsedAt: integer("last_used_at", { mode: "timestamp_ms" }),
  createdAt: createdAt(),
});

export const oauthCodes = sqliteTable("oauth_codes", {
  codeHash: text("code_hash").primaryKey(),
  clientId: text("client_id")
    .notNull()
    .references(() => oauthClients.clientId, { onDelete: "cascade" }),
  redirectUri: text("redirect_uri").notNull(),
  codeChallenge: text("code_challenge").notNull(),
  scopes: text("scopes", { mode: "json" }).$type<string[]>().notNull(),
  resource: text("resource"),
  expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
  createdAt: createdAt(),
});

export const oauthTokenKinds = ["access", "refresh"] as const;

export const oauthTokens = sqliteTable(
  "oauth_tokens",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    tokenHash: text("token_hash").notNull().unique(),
    kind: text("kind", { enum: oauthTokenKinds }).notNull(),
    clientId: text("client_id")
      .notNull()
      .references(() => oauthClients.clientId, { onDelete: "cascade" }),
    scopes: text("scopes", { mode: "json" }).$type<string[]>().notNull(),
    resource: text("resource"),
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
    revokedAt: integer("revoked_at", { mode: "timestamp_ms" }),
    createdAt: createdAt(),
  },
  (t) => [index("oauth_tokens_client").on(t.clientId)],
);

export const grantKinds = ["app", "create_apps"] as const;
export type GrantKind = (typeof grantKinds)[number];

/** What an OAuth client may touch. `app` grants name an app; `create_apps` grants do not. */
export const grants = sqliteTable(
  "grants",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    clientId: text("client_id")
      .notNull()
      .references(() => oauthClients.clientId, { onDelete: "cascade" }),
    appName: text("app_name").references(() => apps.name, { onDelete: "cascade" }),
    kind: text("kind", { enum: grantKinds }).notNull(),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("grants_unique").on(t.clientId, t.kind, t.appName)],
);

export const gitTokenSources = ["oauth", "personal"] as const;

export const gitTokens = sqliteTable(
  "git_tokens",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    tokenHash: text("token_hash").notNull().unique(),
    appName: text("app_name")
      .notNull()
      .references(() => apps.name, { onDelete: "cascade" }),
    source: text("source", { enum: gitTokenSources }).notNull(),
    /** Set when `source = 'oauth'`: the client this token was issued to. */
    clientId: text("client_id").references(() => oauthClients.clientId, { onDelete: "cascade" }),
    label: text("label"),
    lastUsedAt: integer("last_used_at", { mode: "timestamp_ms" }),
    revokedAt: integer("revoked_at", { mode: "timestamp_ms" }),
    createdAt: createdAt(),
  },
  (t) => [index("git_tokens_app").on(t.appName)],
);

export const backupReasons = ["promote", "manual"] as const;

export const backups = sqliteTable(
  "backups",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    appName: text("app_name")
      .notNull()
      .references(() => apps.name, { onDelete: "cascade" }),
    fileName: text("file_name").notNull(),
    reason: text("reason", { enum: backupReasons }).notNull(),
    createdAt: createdAt(),
  },
  (t) => [index("backups_app").on(t.appName)],
);

export const promotionStatuses = ["building", "live", "superseded", "expired", "failed", "cancelled"] as const;
export type PromotionStatus = (typeof promotionStatuses)[number];

export const promotions = sqliteTable(
  "promotions",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    appName: text("app_name")
      .notNull()
      .references(() => apps.name, { onDelete: "cascade" }),
    commit: text("commit").notNull(),
    backupId: integer("backup_id").references(() => backups.id, { onDelete: "set null" }),
    status: text("status", { enum: promotionStatuses }).notNull(),
    logTail: text("log_tail"),
    createdAt: createdAt(),
  },
  (t) => [index("promotions_app").on(t.appName)],
);

export const jobTypes = ["create", "promote", "rollback", "backup", "restore", "restart", "exec", "upgrade", "copy-data", "export"] as const;
export type JobType = (typeof jobTypes)[number];
export const jobStatuses = ["queued", "running", "succeeded", "failed", "cancelled"] as const;
export type JobStatus = (typeof jobStatuses)[number];

/** Long operations. Not tied to apps by FK: the outcome of a failed create must outlive the app. */
export const jobs = sqliteTable(
  "jobs",
  {
    /** Random, so an id cannot be guessed. */
    id: text("id").primaryKey(),
    appName: text("app_name").notNull(),
    type: text("type", { enum: jobTypes }).notNull(),
    status: text("status", { enum: jobStatuses }).notNull(),
    /** Audit actor: `admin` or `client:<client_id>`. */
    actor: text("actor").notNull(),
    clientId: text("client_id"),
    /** What it is doing now, or was doing when it ended. */
    step: text("step"),
    result: text("result", { mode: "json" }).$type<Record<string, unknown>>(),
    error: text("error"),
    logTail: text("log_tail"),
    createdAt: createdAt(),
    startedAt: integer("started_at", { mode: "timestamp_ms" }),
    finishedAt: integer("finished_at", { mode: "timestamp_ms" }),
  },
  (t) => [index("jobs_app").on(t.appName, t.status)],
);

/** Append-only record of who did what. Not tied to apps by FK so history survives app deletion. */
export const auditLog = sqliteTable(
  "audit_log",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    actor: text("actor").notNull(),
    action: text("action").notNull(),
    appName: text("app_name"),
    detail: text("detail", { mode: "json" }).$type<Record<string, unknown>>(),
    createdAt: createdAt(),
  },
  (t) => [index("audit_log_app").on(t.appName), index("audit_log_created").on(t.createdAt)],
);
