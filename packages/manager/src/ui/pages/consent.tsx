import type { ClientGrants } from "../../oauth/grants.js";
import { Layout } from "../layout.js";

export function ConsentPage(p: {
  csrf: string;
  requestId: string;
  clientName: string;
  clientId: string;
  redirectUri: string;
  apps: string[];
  current: ClientGrants;
}) {
  let callbackHost = p.redirectUri;
  try {
    callbackHost = new URL(p.redirectUri).host;
  } catch {
    // Show the raw value.
  }
  return (
    <Layout title="Connect" logoutCsrf={p.csrf}>
      <section class="card narrow wide">
        <h1>Connect {p.clientName}?</h1>
        <p>
          <strong>{p.clientName}</strong> wants to use App Toolchest over MCP. It will return to{" "}
          <code>{callbackHost}</code>.
        </p>
        <p class="muted">
          Grant only what it needs. You can change or revoke this later under Connections. The coding agent can read
          logs, change code and run commands inside the apps you select.
        </p>
        <form method="post" action="/oauth/consent">
          <input type="hidden" name="_csrf" value={p.csrf} />
          <input type="hidden" name="request" value={p.requestId} />
          <fieldset>
            <legend>Permissions</legend>
            <label class="check">
              <input type="checkbox" name="create_apps" checked={p.current.createApps || p.apps.length === 0} />
              Create new apps <span class="muted">(it gets access to apps it creates)</span>
            </label>
            {p.apps.length > 0 && <p class="muted">Existing apps:</p>}
            {p.apps.map((name) => (
              <label class="check">
                <input type="checkbox" name="app" value={name} checked={p.current.apps.has(name)} />
                {name}
              </label>
            ))}
          </fieldset>
          <p class="muted small">
            MCP connections work from this machine only (the manager answers OAuth on localhost). Using it from another
            computer needs HTTPS, which is not set up in this version.
          </p>
          <div class="actions">
            <button type="submit" name="decision" value="approve">
              Approve
            </button>
            <button type="submit" name="decision" value="deny" class="secondary">
              Deny
            </button>
          </div>
        </form>
        <p class="muted small">
          Client ID <code>{p.clientId}</code>
        </p>
      </section>
    </Layout>
  );
}

export function ConsentResultPage(p: { csrf: string; target?: string; approved?: boolean; expired?: boolean }) {
  if (p.expired || !p.target) {
    return (
      <Layout title="Connect" logoutCsrf={p.csrf}>
        <section class="card narrow">
          <h1>Request expired</h1>
          <p>This connection request is no longer valid. Start the connection again from your coding tool.</p>
        </section>
      </Layout>
    );
  }
  return (
    <Layout title="Connect" logoutCsrf={p.csrf}>
      <meta http-equiv="refresh" content={`0;url=${p.target}`} />
      <section class="card narrow">
        <h1>{p.approved ? "Connected" : "Denied"}</h1>
        <p>{p.approved ? "Returning to your coding tool…" : "Telling your coding tool that access was denied…"}</p>
        <p>
          <a href={p.target}>Continue</a> if nothing happens.
        </p>
      </section>
    </Layout>
  );
}
