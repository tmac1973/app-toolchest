import "./style.css";
import { pb } from "./pb.ts";

const app = document.querySelector<HTMLDivElement>("#app");
if (!app) throw new Error("#app element missing");

app.innerHTML = `
  <main>
    <h1>Your app is running</h1>
    <p>Edit <code>src/main.ts</code>, commit, and push. The preview updates on every push.</p>
    <p id="pb-status" class="muted">Checking PocketBase…</p>
  </main>
`;

const status = document.querySelector<HTMLParagraphElement>("#pb-status");
pb.health
  .check()
  .then(() => {
    if (status) status.textContent = "PocketBase is connected.";
  })
  .catch((err: unknown) => {
    if (status) status.textContent = `PocketBase is not reachable: ${String(err)}`;
  });
