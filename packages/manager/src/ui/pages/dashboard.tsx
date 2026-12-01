import { Layout } from "../layout.js";

export function DashboardPage({ csrf }: { csrf: string }) {
  return (
    <Layout title="Apps" logoutCsrf={csrf}>
      <section class="card">
        <h1>Apps</h1>
        <p class="muted">No apps yet.</p>
      </section>
    </Layout>
  );
}
