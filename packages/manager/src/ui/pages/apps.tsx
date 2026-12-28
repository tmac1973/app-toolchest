import { isBusy, type AppView } from "../../apps/service.js";
import { ErrorNote, Layout } from "../layout.js";

export function StatusBadge({ status }: { status: AppView["status"] }) {
  return <span class={`badge badge-${status}`}>{status}</span>;
}

export function AppsPage({
  apps,
  csrf,
  error,
  name,
}: {
  apps: AppView[];
  csrf: string;
  error?: string | undefined;
  name?: string | undefined;
}) {
  return (
    <Layout title="Apps" logoutCsrf={csrf}>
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
          <button type="submit">Create app</button>
        </form>
      </section>
    </Layout>
  );
}
