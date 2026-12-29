import { DEFAULT_TEMPLATE, isBusy, type AppView } from "../../apps/service.js";
import type { Template } from "../../templates/registry.js";
import { ErrorNote, Layout } from "../layout.js";

export function StatusBadge({ status }: { status: AppView["status"] }) {
  return <span class={`badge badge-${status}`}>{status}</span>;
}

export function AppsPage({
  apps,
  templates,
  csrf,
  error,
  name,
  template = DEFAULT_TEMPLATE,
  empty = false,
  warning,
}: {
  apps: AppView[];
  templates: Template[];
  csrf: string;
  error?: string | undefined;
  name?: string | undefined;
  /** The template chosen in the form. */
  template?: string | undefined;
  empty?: boolean;
  /** Something about this server that needs the owner. */
  warning?: string | null | undefined;
}) {
  return (
    <Layout title="Apps" logoutCsrf={csrf}>
      <ErrorNote message={warning ?? undefined} />
      <section class="card">
        <h1>Apps</h1>
        {apps.length === 0 ? (
          <p class="muted">No apps yet. Create one below, or ask your coding agent to create one over MCP.</p>
        ) : (
          <table class="apps">
            <thead>
              <tr>
                <th>Name</th>
                <th>Status</th>
                <th>Preview</th>
                <th>Live</th>
              </tr>
            </thead>
            <tbody>
              {apps.map((a) => (
                <tr>
                  <td>
                    <a href={`/apps/${a.name}`}>{a.name}</a>
                  </td>
                  <td>
                    <StatusBadge status={a.status} />
                    {a.updateTo && !isBusy(a.status) && (
                      <>
                        {" "}
                        <a class="badge badge-update" href={`/apps/${a.name}`} title={`Template ${a.templateVersion} → ${a.updateTo}`}>
                          update
                        </a>
                      </>
                    )}
                  </td>
                  <td>
                    <a href={a.urls.preview} target="_blank" rel="noopener">
                      preview
                    </a>
                  </td>
                  <td>
                    <a href={a.urls.live} target="_blank" rel="noopener">
                      live
                    </a>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>

      <section class="card">
        <h2>New app</h2>
        <ErrorNote message={error} />
        <form method="post" action="/apps" class="inline">
          <input type="hidden" name="_csrf" value={csrf} />
          <label>
            Name <span class="muted">(lowercase letters, digits and dashes; used in the URL)</span>
            <input
              name="name"
              required
              minlength={3}
              maxlength={32}
              pattern="[a-z][a-z0-9\-]{1,30}[a-z0-9]"
              placeholder="my-game"
              value={name ?? ""}
            />
          </label>
          <fieldset>
            <legend>Template</legend>
            {templates.map((t) => (
              <label class="check">
                <input type="radio" name="template" value={t.id} checked={t.id === template} required />
                <span>
                  {t.title} <span class="muted">({t.id})</span>
                  <br />
                  <span class="muted small">{t.description}</span>
                </span>
              </label>
            ))}
          </fieldset>
          <label class="check">
            <input type="checkbox" name="empty" value="yes" checked={empty} />
            <span>
              Start empty, for an existing project
              <br />
              <span class="muted small">Leaves out the starter code, so you can push a project with its git history.</span>
            </span>
          </label>
          <button type="submit">Create app</button>
        </form>
      </section>
    </Layout>
  );
}
