import type { BackupView } from "../../apps/backups.js";
import type { ExportView } from "../../apps/export.js";
import type { PromotionView } from "../../apps/releases.js";
import { canCancel, isActive, type JobView } from "../../jobs/service.js";
import { isBusy, type AppView } from "../../apps/service.js";
import type { GitCommands } from "../../git/commands.js";
import type { CommitInfo } from "../../git/repos.js";
import type { GitTokenInfo } from "../../git/tokens.js";
import { compareVersions } from "../../templates/registry.js";
import { ErrorNote, Layout } from "../layout.js";
import { StatusBadge } from "./apps.js";

/** The status block. While the app is being created it re-fetches itself every 2 s. */
export function AppStatusBlock({ app }: { app: AppView }) {
  const polling = isBusy(app.status);
  return (
    <div
      id="app-status"
      {...(polling
        ? { "hx-get": `/apps/${app.name}/status`, "hx-trigger": "every 2s", "hx-swap": "outerHTML" }
        : {})}
    >
      <p>
        <StatusBadge status={app.status} />
        {app.status === "creating" && <span class="muted"> Setting up the container and installing dependencies…</span>}
      </p>
      {app.statusDetail && <pre class="detail">{app.statusDetail}</pre>}
    </div>
  );
}

/**
 * Jobs that wait or run now, plus the one just started from this page. While
 * any is active the block re-fetches itself; when all have ended the server
 * asks for a full reload, which shows the outcome and the new state.
 */
export function JobsBlock({ app, jobs, focus, csrf }: { app: string; jobs: JobView[]; focus?: string | undefined; csrf: string }) {
  const active = jobs.some((j) => isActive(j.status));
  const query = focus ? `?job=${encodeURIComponent(focus)}` : "";
  return (
    <div
      id="app-jobs"
      {...(active ? { "hx-get": `/apps/${app}/jobs${query}`, "hx-trigger": "every 2s", "hx-swap": "outerHTML" } : {})}
    >
      {jobs.map((j) => (
        <JobLine app={app} job={j} csrf={csrf} />
      ))}
    </div>
  );
}

const JOB_NAMES: Record<JobView["type"], string> = {
  create: "Create",
  promote: "Promote",
  rollback: "Rollback",
  backup: "Backup",
  restore: "Restore",
  restart: "Process restart",
  exec: "Command",
  upgrade: "Upgrade",
  "copy-data": "Copy to preview",
  export: "Export",
};

function progress(job: JobView): string {
  if (job.cancelRequested) return "is stopping";
  if (job.status === "queued") return "is waiting for its turn";
  return `is running${job.step ? `: ${job.step}` : ""}`;
}

function JobLine({ app, job, csrf }: { app: string; job: JobView; csrf: string }) {
  const name = JOB_NAMES[job.type];
  if (isActive(job.status)) {
    return (
      <div class="job" role="status">
        <span>
          <strong>{name}</strong> {progress(job)}…
        </span>
        {canCancel(job) && !job.cancelRequested && (
          <form method="post" action={`/apps/${app}/jobs/${job.id}/cancel`}>
            <input type="hidden" name="_csrf" value={csrf} />
            <button type="submit" class="secondary">
              Cancel
            </button>
          </form>
        )}
      </div>
    );
  }
  if (job.status === "succeeded") {
    return (
      <p class="notice" role="status">
        {name} finished.
      </p>
    );
  }
  return (
    <div class="error" role="alert">
      <p>
        {name} {job.status === "cancelled" ? "was cancelled" : `failed${job.step ? ` (${job.step})` : ""}`}: {job.error}
      </p>
      {job.logTail && (
        <details>
          <summary>log</summary>
          <pre class="detail">{job.logTail}</pre>
        </details>
      )}
    </div>
  );
}

function ActionButton({ app, action, label, csrf }: { app: AppView; action: string; label: string; csrf: string }) {
  return (
    <form method="post" action={`/apps/${app.name}/${action}`}>
      <input type="hidden" name="_csrf" value={csrf} />
      <button type="submit" class="secondary">
        {label}
      </button>
    </form>
  );
}

/**
 * Live logs over Server-Sent Events. Changing the source swaps in a new panel,
 * which closes the old stream and opens one for the new source.
 */
export function LogsPanel({ app, source, sources }: { app: string; source: string; sources: string[] }) {
  return (
    <div id="logs-panel">
      <form
        class="inline-row"
        hx-get={`/apps/${app}/logs/panel`}
        hx-target="#logs-panel"
        hx-swap="outerHTML"
        hx-trigger="change"
      >
        <label>
          Source{" "}
          <select name="source">
            {sources.map((s) => (
              <option value={s} selected={s === source}>
                {s}
              </option>
            ))}
          </select>
        </label>
      </form>
      <div
        class="log-view"
        role="log"
        aria-live="off"
        hx-ext="sse"
        sse-connect={`/apps/${app}/logs/stream?source=${source}`}
        sse-swap="lines"
        hx-swap="beforeend"
      ></div>
    </div>
  );
}

function LogsCard({ app, sources }: { app: AppView; sources: string[] }) {
  return (
    <section class="card">
      <h2>Logs</h2>
      <p class="muted">Every process in the container, jobs and the agent, as they happen.</p>
      <LogsPanel app={app.name} source="all" sources={sources} />
    </section>
  );
}

export interface GitSection {
  cloneUrl: string;
  commits: CommitInfo[];
  tokens: GitTokenInfo[];
  /** A token just created, and what to run with it; shown once. */
  newToken?: { token: string; commands: GitCommands } | undefined;
  lastPush?: { action: string; detail: Record<string, unknown> | null; at: Date } | undefined;
}

/** A string field from audit detail, or a fallback. */
function str(v: unknown, fallback = ""): string {
  return typeof v === "string" ? v : fallback;
}

function fmt(d: Date | null): string {
  return d ? d.toISOString().replace("T", " ").slice(0, 16) + " UTC" : "never";
}

function GitCard({ app, csrf, git }: { app: AppView; csrf: string; git: GitSection }) {
  const live = git.tokens.filter((t) => !t.revokedAt);
  const push = git.lastPush;
  const pushFailed = push && push.action !== "git.push";
  return (
    <section class="card">
      <h2>Git</h2>
      <p class="muted">
        Push to <code>main</code> to update the preview. Coding agents get their own token through MCP
        (<code>app_connect</code>); personal tokens are for you.
      </p>
      <dl class="facts">
        <dt>Clone URL</dt>
        <dd>
          <code>{git.cloneUrl}</code>
        </dd>
        <dt>Last push</dt>
        <dd>
          {push ? (
            <span class={pushFailed ? "error-text" : ""}>
              {fmt(push.at)} —{" "}
              {pushFailed
                ? `preview not updated: ${str(push.detail?.error, "unknown error")}`
                : `preview at ${str(push.detail?.commit).slice(0, 12)}`}
            </span>
          ) : (
            "no pushes yet"
          )}
        </dd>
      </dl>

      {git.newToken && (
        <div class="token-once" role="status">
          <p>
            <strong>New token.</strong> Copy it now; it is not shown again.
          </p>
          <pre>{git.newToken.token}</pre>
          {git.newToken.commands.caFile && (
            <p>
              First save <a href="/ca.crt">this server's certificate</a> as <code>{git.newToken.commands.caFile}</code>, where git will
              look for it.
            </p>
          )}
          <p class="muted">{app.previewCommit ? "Clone with:" : "In your project, run:"}</p>
          <pre>{app.previewCommit ? git.newToken.commands.clone : git.newToken.commands.addRemote}</pre>
        </div>
      )}

      <h3>Tokens</h3>
      {live.length === 0 ? (
        <p class="muted">No active tokens.</p>
      ) : (
        <table class="apps">
          <thead>
            <tr>
              <th>Token</th>
              <th>Created</th>
              <th>Last used</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            {live.map((t) => (
              <tr>
                <td>{t.source === "personal" ? (t.label ?? "personal") : `agent (${t.clientId ?? "oauth"})`}</td>
                <td>{fmt(t.createdAt)}</td>
                <td>{fmt(t.lastUsedAt)}</td>
                <td>
                  <form method="post" action={`/apps/${app.name}/git-tokens/${t.id}/revoke`}>
                    <input type="hidden" name="_csrf" value={csrf} />
                    <button type="submit" class="link">
                      Revoke
                    </button>
                  </form>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <form method="post" action={`/apps/${app.name}/git-tokens`} class="inline-row">
        <input type="hidden" name="_csrf" value={csrf} />
        <input name="label" placeholder="Label, e.g. laptop" maxlength={60} required />
        <button type="submit" class="secondary">
          Create personal token
        </button>
      </form>

      <h3>Recent commits on main</h3>
      {git.commits.length === 0 && <p class="muted">No commits yet.</p>}
      <ul class="commits">
        {git.commits.map((c) => (
          <li>
            <code>{c.sha.slice(0, 10)}</code> {c.subject}{" "}
            <span class="muted">
              — {c.author}, {fmt(c.date)}
            </span>
            {c.sha === app.previewCommit && <span class="badge">preview</span>}
            {c.sha === app.liveCommit && <span class="badge badge-running">live</span>}
          </li>
        ))}
      </ul>
    </section>
  );
}

/** False for apps on a template without a backend. */
const hasData = (app: AppView) => app.backend !== "none";

export interface LiveSection {
  promotions: PromotionView[];
  backups: BackupView[];
  /** False when the app is not running and backups come from records only. */
  backupsLive: boolean;
  /** Whether there is data, and preview and live each have their own. */
  splitData: boolean;
  /** The bundle made last, if it is still there. */
  exported: ExportView | null;
}

function size(bytes: number | null): string {
  if (bytes === null) return "—";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function LiveCard({ app, csrf, git, live }: { app: AppView; csrf: string; git: GitSection; live: LiveSection }) {
  const running = app.status === "running";
  return (
    <section class="card">
      <h2>Live</h2>
      <p>
        {app.liveCommit ? (
          <>
            Serving <code>{app.liveCommit.slice(0, 12)}</code> at{" "}
            <a href={app.urls.live} target="_blank" rel="noopener">
              {app.urls.live}
            </a>
          </>
        ) : (
          <span class="muted">Nothing promoted yet. The live URL answers "Not promoted yet".</span>
        )}
      </p>
      {running && git.commits.length === 0 ? (
        <p class="muted">Push some code first, then you can promote it.</p>
      ) : running ? (
        <form method="post" action={`/apps/${app.name}/promote`} class="inline-row">
          <input type="hidden" name="_csrf" value={csrf} />
          <select name="ref" aria-label="Commit to promote">
            {git.commits.map((c, i) => (
              <option value={c.sha} selected={i === 0}>
                {c.sha.slice(0, 10)} {c.subject.slice(0, 50)}
                {i === 0 ? " (main)" : ""}
              </option>
            ))}
          </select>
          <button type="submit">Promote</button>
        </form>
      ) : (
        <p class="muted">Start the app to promote or roll back.</p>
      )}
      <p class="muted">
        Promote {hasData(app) && "backs up the data, "}runs npm run build, and switches live only if the build passes.
        {live.splitData &&
          " It then applies new migrations to the live data. If the new version doesn't start, live goes back to the old one with its data."}{" "}
        {hasData(app)
          ? "A rollback changes the code only: data stays as it is, and migrations are not undone."
          : "A rollback puts an earlier build back."}
      </p>

      {live.promotions.length > 0 && (
        <>
          <h3>Promotions</h3>
          <table class="apps">
            <thead>
              <tr>
                <th>#</th>
                <th>Commit</th>
                <th>Status</th>
                <th>When</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {live.promotions.map((p) => (
                <tr>
                  <td>{p.id}</td>
                  <td>
                    <code>{p.commit.slice(0, 10)}</code>
                  </td>
                  <td>
                    <span class={`badge badge-${p.status === "live" ? "running" : p.status === "failed" ? "error" : "stopped"}`}>
                      {p.status}
                    </span>
                    {p.status === "failed" && p.logTail && (
                      <details>
                        <summary>log</summary>
                        <pre class="detail">{p.logTail}</pre>
                      </details>
                    )}
                  </td>
                  <td>{fmt(p.createdAt)}</td>
                  <td>
                    {running && p.status === "superseded" && p.commit !== app.liveCommit && (
                      <form method="post" action={`/apps/${app.name}/rollback`}>
                        <input type="hidden" name="_csrf" value={csrf} />
                        <input type="hidden" name="promotion" value={String(p.id)} />
                        <button type="submit" class="link">
                          Roll back to this
                        </button>
                      </form>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}
    </section>
  );
}

function BackupsCard({ app, csrf, live }: { app: AppView; csrf: string; live: LiveSection }) {
  const running = app.status === "running";
  return (
    <section class="card">
      <h2>Backups</h2>
      <p class="muted">
        {live.splitData ? "The live data." : "The app's data."} A backup is taken automatically before every promote.
        {!live.backupsLive && " The app is not running, so only recorded backups are listed."}
      </p>
      {live.backups.length === 0 ? (
        <p class="muted">No backups yet.</p>
      ) : (
        <table class="apps">
          <thead>
            <tr>
              <th>Name</th>
              <th>Reason</th>
              <th>Size</th>
              <th>When</th>
            </tr>
          </thead>
          <tbody>
            {live.backups.map((b) => (
              <tr>
                <td>
                  <code>{b.name}</code>
                </td>
                <td>{b.reason ?? "—"}</td>
                <td>{size(b.size)}</td>
                <td>{fmt(b.createdAt)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {running && (
        <>
          <form method="post" action={`/apps/${app.name}/backups`} class="inline-row">
            <input type="hidden" name="_csrf" value={csrf} />
            <button type="submit" class="secondary">
              Back up now
            </button>
          </form>
          {live.backups.length > 0 && (
            <form method="post" action={`/apps/${app.name}/backups/restore`} class="restore">
              <h3>Restore</h3>
              <p class="muted">
                Replaces all current {live.splitData ? "live data" : "data"} in <strong>{app.name}</strong> with the backup. Data written since then is
                lost. Back up first if unsure.
              </p>
              <input type="hidden" name="_csrf" value={csrf} />
              <label>
                Backup
                <select name="name">
                  {live.backups.map((b) => (
                    <option value={b.name}>{b.name}</option>
                  ))}
                </select>
              </label>
              <label>
                Type <code>{app.name}</code> to confirm
                <input name="confirm" required autocomplete="off" />
              </label>
              <button type="submit" class="danger">
                Restore backup
              </button>
            </form>
          )}
        </>
      )}
    </section>
  );
}

function PreviewDataCard({ app, csrf }: { app: AppView; csrf: string }) {
  return (
    <section class="card">
      <h2>Preview data</h2>
      <p class="muted">
        Preview has its own data, so trying things out there never touches live. You can start over with a copy of the
        live data, including its accounts and files. Migrations that are only on preview are applied to the copy.
      </p>
      <form method="post" action={`/apps/${app.name}/copy-data`}>
        <input type="hidden" name="_csrf" value={csrf} />
        <label class="check">
          <input type="checkbox" name="confirm" value="replace" required /> Replace all data on preview
        </label>
        <button type="submit" class="secondary">
          Copy live data to preview
        </button>
      </form>
    </section>
  );
}

function ExportCard({ app, csrf, exported }: { app: AppView; csrf: string; exported: ExportView | null }) {
  return (
    <section class="card">
      <h2>Export</h2>
      <p class="muted">
        Makes one file that runs the live version on any machine with Docker or Podman, without App Toolchest: a
        container image, a <code>compose.yaml</code> and a README.
      </p>
      {exported && (
        <p>
          <a href={`/apps/${app.name}/exports/${exported.file}`} download={exported.file}>
            {exported.file}
          </a>{" "}
          <span class="muted">
            ({size(exported.size)}, {fmt(exported.createdAt)}). A new export replaces it.
          </span>
        </p>
      )}
      <form method="post" action={`/apps/${app.name}/export`}>
        <input type="hidden" name="_csrf" value={csrf} />
        {hasData(app) && (
          <>
            <label class="check">
              <input type="checkbox" name="data" value="yes" disabled={app.status !== "running" || !app.liveCommit} /> Include
              live data
            </label>
            <p class="muted">
              With data, the file holds all records, uploads, user accounts and password hashes
              {app.backend === "sqlite" && ", and any secret the app itself stored"}. Keep it as safe as the app.
              {app.status !== "running" && " Start the app to include data."}
            </p>
          </>
        )}
        <button type="submit" class="secondary" disabled={!app.liveCommit}>
          Export live version
        </button>
        {!app.liveCommit && <p class="muted">Promote the app first; an export is always of the live version.</p>}
      </form>
    </section>
  );
}

/** For an app that was created empty, until the first push. */
function FirstPushCard({ app }: { app: AppView }) {
  return (
    <section class="card">
      <h2>Waiting for the first push</h2>
      <p>
        This app has no code yet, so the preview doesn't answer. Ask your coding agent to bring your project over: it reads{" "}
        <code>template_guide</code>, changes what the <code>{app.template}</code> template needs, and pushes.
      </p>
      <p class="muted">
        To do it yourself, create a personal token under Git, add the remote it shows you to your project, and run{" "}
        <code>git push toolchest HEAD:main</code>.
      </p>
    </section>
  );
}

function UpgradeCard({ app, csrf }: { app: AppView; csrf: string }) {
  return (
    <section class="card">
      <h2>Upgrade</h2>
      <p>
        This app runs on version {app.templateVersion} of its template. Upgrading moves it to a new container with version{" "}
        {app.updateTo}. Its code, {hasData(app) && "data, "}URLs and connections stay the same.
      </p>
      {app.backend === "pocketbase" && compareVersions(app.templateVersion, "2.0.0") < 0 && (
        <p>
          <strong>From version 2.0.0, preview and live have separate data.</strong> Both start with the data the app has
          now. After that, accounts and records made on one don't appear on the other.
        </p>
      )}
      <p class="muted">
        {app.status === "running"
          ? `${hasData(app) ? "The data is backed up first, and preview" : "Preview"} and live are down for up to a few minutes.`
          : "The app is started once to check it, then stopped again."}{" "}
        If the new container doesn't work, the old one comes back with the files as they were.
      </p>
      <form method="post" action={`/apps/${app.name}/upgrade`}>
        <input type="hidden" name="_csrf" value={csrf} />
        <button type="submit">Upgrade to {app.updateTo}</button>
      </form>
    </section>
  );
}

export function AppDetailPage({
  app,
  csrf,
  error,
  git,
  live,
  shell,
  logSources = ["all"],
  jobs = [],
  focus,
}: {
  app: AppView;
  csrf: string;
  error?: string | undefined;
  logSources?: string[];
  git?: GitSection | undefined;
  live?: LiveSection | undefined;
  /** Whether the owner allows shell access (`allowExec`). */
  shell: boolean;
  jobs?: JobView[] | undefined;
  /** The job started from this page. */
  focus?: string | undefined;
}) {
  const busy = isBusy(app.status);
  return (
    <Layout title={app.name} logoutCsrf={csrf}>
      <p>
        <a href="/">← Apps</a>
      </p>
      <section class="card">
        <h1>{app.name}</h1>
        <ErrorNote message={error} />
        <AppStatusBlock app={app} />
        <JobsBlock app={app.name} jobs={jobs} focus={focus} csrf={csrf} />
        <dl class="facts">
          <dt>Preview</dt>
          <dd>
            <a href={app.urls.preview} target="_blank" rel="noopener">
              {app.urls.preview}
            </a>
          </dd>
          <dt>Live</dt>
          <dd>
            <a href={app.urls.live} target="_blank" rel="noopener">
              {app.urls.live}
            </a>
          </dd>
          <dt>Template</dt>
          <dd>
            {app.template} {app.templateVersion}
            {app.updateTo && (
              <strong>
                {" "}
                · Update available: {app.templateVersion} → {app.updateTo}
              </strong>
            )}
          </dd>
          <dt>Preview commit</dt>
          <dd>
            <code>{app.previewCommit?.slice(0, 12) ?? "—"}</code>
          </dd>
          <dt>Live commit</dt>
          <dd>
            <code>{app.liveCommit?.slice(0, 12) ?? "not promoted"}</code>
          </dd>
        </dl>
        {!busy && (
          <div class="actions">
            {app.status === "stopped" || app.status === "error" ? (
              <ActionButton app={app} action="start" label="Start" csrf={csrf} />
            ) : (
              <ActionButton app={app} action="stop" label="Stop" csrf={csrf} />
            )}
            <ActionButton app={app} action="restart" label="Restart" csrf={csrf} />
            {shell && app.status === "running" && (
              <a class="button" href={`/apps/${app.name}/terminal`} target="_blank" rel="noopener">
                Open terminal
              </a>
            )}
          </div>
        )}
      </section>

      {!busy && !app.previewCommit && <FirstPushCard app={app} />}
      {app.updateTo && (app.status === "running" || app.status === "stopped") && <UpgradeCard app={app} csrf={csrf} />}
      {git && live && !busy && <LiveCard app={app} csrf={csrf} git={git} live={live} />}
      {git && !busy && <GitCard app={app} csrf={csrf} git={git} />}
      {live && !busy && hasData(app) && <BackupsCard app={app} csrf={csrf} live={live} />}
      {live?.splitData && app.status === "running" && <PreviewDataCard app={app} csrf={csrf} />}
      {live && !busy && <ExportCard app={app} csrf={csrf} exported={live.exported} />}
      {app.status === "running" && <LogsCard app={app} sources={logSources} />}

      {!busy && (
        <section class="card danger">
          <h2>Delete app</h2>
          <p class="muted">
            This removes the container, the code{hasData(app) && ", the database"} and all {hasData(app) ? "backups" : "builds"} for <strong>{app.name}</strong>. It
            cannot be undone.
          </p>
          <form method="post" action={`/apps/${app.name}/delete`}>
            <input type="hidden" name="_csrf" value={csrf} />
            <label>
              Type <code>{app.name}</code> to confirm
              <input name="confirm" required autocomplete="off" />
            </label>
            <button type="submit" class="danger">
              Delete {app.name}
            </button>
          </form>
        </section>
      )}
    </Layout>
  );
}

export function NotFoundPage({ csrf, message, job }: { csrf: string; message: string; job?: JobView | undefined }) {
  return (
    <Layout title="Not found" logoutCsrf={csrf}>
      <section class="card">
        <h1>Not found</h1>
        <p>{message}</p>
        {job && <JobLine app={job.appName} job={job} csrf={csrf} />}
        <p>
          <a href="/">← Apps</a>
        </p>
      </section>
    </Layout>
  );
}
