import "./style.css";

const app = document.querySelector<HTMLDivElement>("#app");
if (!app) throw new Error("#app element missing");

app.innerHTML = `
  <main>
    <h1>Your app is running</h1>
    <p>Edit <code>src/main.ts</code>, commit, and push. The preview updates on every push.</p>
  </main>
`;
