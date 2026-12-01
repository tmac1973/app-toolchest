import type { ClientGrants } from "../../oauth/grants.js";
import { Layout } from "../layout.js";

export interface ConnectionView {
  clientId: string;
  name: string | null;
  createdAt: Date;
  lastUsedAt: Date | null;
  grants: ClientGrants;
}

function fmt(d: Date | null): string {
  return d ? d.toISOString().replace("T", " ").slice(0, 16) + " UTC" : "never";
}

export function ConnectionsPage({
  csrf,
  connections,
  apps,
  publicUrl,
}: {
  csrf: string;
  connections: ConnectionView[];
  apps: string[];
  publicUrl: string;
}) {
  return (
    <Layout title="Connections" logoutCsrf={csrf}>
      <p>
        <a href="/">← Apps</a>
      </p>
      <section class="card">
        <h1>Connections</h1>
        <p class="muted">Coding tools connected over MCP. Each one only sees the apps you grant it.</p>
        <p>
          MCP URL: <code>{publicUrl}/mcp</code>
        </p>
        <pre>{`claude mcp add --transport http toolchest ${publicUrl}/mcp`}</pre>
      </section>

      {connections.length === 0 && (
        <section class="card">
          <p class="muted">No connections yet. Add the MCP URL to your coding tool; it will ask you to approve here.</p>
        </section>
      )}

      {connections.map((c) => (
        <section class="card">
          <h2>{c.name ?? "Unnamed client"}</h2>
          <p class="muted small">
            <code>{c.clientId}</code> · connected {fmt(c.createdAt)} · last used {fmt(c.lastUsedAt)}
          </p>
          <form method="post" action={`/connections/${c.clientId}/grants`}>
            <input type="hidden" name="_csrf" value={csrf} />
            <fieldset>
              <legend>Permissions</legend>
              <label class="check">
                <input type="checkbox" name="create_apps" checked={c.grants.createApps} />
                Create new apps
              </label>
              {apps.map((name) => (
                <label class="check">
                  <input type="checkbox" name="app" value={name} checked={c.grants.apps.has(name)} />
                  {name}
                </label>
              ))}
            </fieldset>
            <div class="actions">
              <button type="submit" class="secondary">
                Save permissions
              </button>
            </div>
          </form>
          <form method="post" action={`/connections/${c.clientId}/revoke`} class="inline-row">
            <input type="hidden" name="_csrf" value={csrf} />
            <button type="submit" class="danger">
              Revoke connection
            </button>
            <span class="muted small">Signs it out and stops its git access.</span>
          </form>
        </section>
      ))}
    </Layout>
  );
}
