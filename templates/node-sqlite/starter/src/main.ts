import "./style.css";

const app = document.querySelector<HTMLDivElement>("#app");
if (!app) throw new Error("#app element missing");

app.innerHTML = `
  <main>
    <h1>Your app is running</h1>
    <p>Edit <code>src/main.ts</code> and <code>server/index.ts</code>, commit, and push. The preview updates on every push.</p>
    <p><button id="click" type="button">Click</button> <span id="count">Asking the server…</span></p>
  </main>
`;

const count = document.querySelector<HTMLSpanElement>("#count")!;

async function clicks(method: "GET" | "POST"): Promise<void> {
  try {
    const res = await fetch("/api/clicks", { method });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const body = (await res.json()) as { count: number };
    count.textContent = `${body.count} clicks stored in SQLite`;
  } catch (err) {
    count.textContent = `The server did not answer: ${String(err)}`;
  }
}

document.querySelector("#click")!.addEventListener("click", () => void clicks("POST"));
void clicks("GET");
