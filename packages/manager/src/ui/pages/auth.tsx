import { ErrorNote, Layout } from "../layout.js";
import { MIN_PASSWORD_LENGTH } from "../../auth/password.js";

export function SetupPage({ csrf, error, username }: { csrf: string; error?: string; username?: string }) {
  return (
    <Layout title="Set up">
      <section class="card narrow">
        <h1>Create the admin account</h1>
        <p class="muted">This is a one-time step. This account owns every app on this manager.</p>
        <ErrorNote message={error} />
        <form method="post" action="/setup">
          <input type="hidden" name="_csrf" value={csrf} />
          <label>
            Username
            <input name="username" autocomplete="username" required maxlength={64} value={username ?? ""} />
          </label>
          <label>
            Password <span class="muted">(at least {MIN_PASSWORD_LENGTH} characters)</span>
            <input
              type="password"
              name="password"
              autocomplete="new-password"
              required
              minlength={MIN_PASSWORD_LENGTH}
            />
          </label>
          <label>
            Confirm password
            <input type="password" name="confirm" autocomplete="new-password" required />
          </label>
          <button type="submit">Create account</button>
        </form>
      </section>
    </Layout>
  );
}

export function LoginPage({ csrf, next, error, certificate }: { csrf: string; next: string; error?: string; certificate: boolean }) {
  return (
    <Layout title="Log in">
      <section class="card narrow">
        <h1>Log in</h1>
        <ErrorNote message={error} />
        <form method="post" action="/login">
          <input type="hidden" name="_csrf" value={csrf} />
          <input type="hidden" name="next" value={next} />
          <label>
            Username
            <input name="username" autocomplete="username" required />
          </label>
          <label>
            Password
            <input type="password" name="password" autocomplete="current-password" required />
          </label>
          <button type="submit">Log in</button>
        </form>
        {certificate && (
          <p class="muted">
            Browser warning about this server? <a href="/certificate">Trust its certificate</a>.
          </p>
        )}
      </section>
    </Layout>
  );
}
