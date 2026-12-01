import type { AppView } from "../../apps/service.js";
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

export function AppDetailPage({ app, csrf, error }: { app: AppView; csrf: string; error?: string | undefined }) {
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
