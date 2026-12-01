import type { AppView } from "../../apps/service.js";
import type { CommitInfo } from "../../git/repos.js";
import type { GitTokenInfo } from "../../git/tokens.js";
import { ErrorNote, Layout } from "../layout.js";
import { StatusBadge } from "./apps.js";

/** The status block. While the app is being created it re-fetches itself every 2 s. */
export function AppStatusBlock({ app }: { app: AppView }) {
  const polling = app.status === "creating" || app.status === "deleting";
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

export interface GitSection {
  cloneUrl: string;
  commits: CommitInfo[];
  tokens: GitTokenInfo[];
  /** A token just created; shown once. */
  newToken?: string | undefined;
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
          <pre>{git.newToken}</pre>
          <p class="muted">Clone with:</p>
          <pre>{`git clone ${git.cloneUrl.replace("://", `://toolchest:${git.newToken}@`)}`}</pre>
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

export function AppDetailPage({
  app,
  csrf,
  error,
  git,
}: {
  app: AppView;
  csrf: string;
  error?: string | undefined;
  git?: GitSection | undefined;
}) {
  const busy = app.status === "creating" || app.status === "deleting";
  return (
    <Layout title={app.name} logoutCsrf={csrf}>
      <p>
        <a href="/">← Apps</a>
      </p>
      <section class="card">
        <h1>{app.name}</h1>
        <ErrorNote message={error} />
        <AppStatusBlock app={app} />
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
          </div>
        )}
      </section>

      {git && !busy && <GitCard app={app} csrf={csrf} git={git} />}

      {!busy && (
        <section class="card danger">
          <h2>Delete app</h2>
          <p class="muted">
            This removes the container, the code, the database and all backups for <strong>{app.name}</strong>. It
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

export function NotFoundPage({ csrf, message }: { csrf: string; message: string }) {
  return (
    <Layout title="Not found" logoutCsrf={csrf}>
      <section class="card">
        <h1>Not found</h1>
        <p>{message}</p>
        <p>
          <a href="/">← Apps</a>
        </p>
      </section>
    </Layout>
  );
}
