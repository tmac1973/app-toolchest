/**
 * A coding agent on another computer, for remote-client.podman.test.ts. Runs in
 * a container with Node and git, and nothing of this repository but the MCP SDK.
 *
 *   node remote-client.mjs <mcp url> <app> <password>   # signs in, creates, pushes, looks, publishes
 *   node remote-client.mjs --untrusted <mcp url> <app>  # says how each step fails
 *
 * Prints one line of JSON.
 */
import { execFile } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { UnauthorizedError } from "@modelcontextprotocol/sdk/client/auth.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const run = promisify(execFile);
const sh = (command, cwd) => run("sh", ["-c", command], { cwd, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });

/** What the person does in their browser: log in, approve, and get sent back to the agent. */
async function approveInBrowser(authorizeUrl, password) {
  const cookies = new Map();
  const visit = async (url, form) => {
    const res = await fetch(url, {
      redirect: "manual",
      headers: { cookie: [...cookies].map(([k, v]) => `${k}=${v}`).join("; ") },
      ...(form ? { method: "POST", body: new URLSearchParams(form) } : {}),
    });
    for (const c of res.headers.getSetCookie()) {
      const [pair] = c.split(";");
      cookies.set(pair.slice(0, pair.indexOf("=")), pair.slice(pair.indexOf("=") + 1));
    }
    const location = res.headers.get("location");
    return { url: String(url), status: res.status, text: await res.text(), next: location && new URL(location, url), refresh: res.headers.get("refresh") };
  };
  const csrf = (page) => /name="_csrf" value="([^"]+)"/.exec(page.text)[1];

  let page = await visit(authorizeUrl);
  while (page.next) page = await visit(page.next);
  const target = new URL(page.url).searchParams.get("next");
  page = await visit(new URL("/login", page.url), { _csrf: csrf(page), username: "owner", password, next: target });
  while (page.next) page = await visit(page.next);
  const request = new URL(page.url).searchParams.get("request");
  page = await visit(new URL("/oauth/consent", page.url), { _csrf: csrf(page), request, decision: "approve", create_apps: "on" });
  // The page sends the browser on to the agent's own address on this computer.
  await fetch(page.refresh.replace(/^0;url=/, ""));
}

async function signIn(mcpUrl, password) {
  let code;
  const callback = createServer((req, res) => {
    code = new URL(req.url, "http://x").searchParams.get("code");
    res.end("You can close this window.");
  });
  await new Promise((r) => callback.listen(0, "127.0.0.1", r));
  const redirectUrl = `http://localhost:${callback.address().port}/callback`;
  const saved = {};
  const authProvider = {
    redirectUrl,
    clientMetadata: { client_name: "Remote agent", redirect_uris: [redirectUrl], token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"] },
    clientInformation: () => saved.client,
    saveClientInformation: (c) => void (saved.client = c),
    tokens: () => saved.tokens,
    saveTokens: (t) => void (saved.tokens = t),
    codeVerifier: () => saved.verifier,
    saveCodeVerifier: (v) => void (saved.verifier = v),
    redirectToAuthorization: (url) => approveInBrowser(url, password),
  };
  const first = new StreamableHTTPClientTransport(new URL(mcpUrl), { authProvider });
  await new Client({ name: "remote", version: "1" }).connect(first).then(
    () => Promise.reject(new Error("connected without signing in")),
    (err) => (err instanceof UnauthorizedError ? undefined : Promise.reject(err)),
  );
  await first.finishAuth(code);
  callback.close();
  const client = new Client({ name: "remote", version: "1" });
  await client.connect(new StreamableHTTPClientTransport(new URL(mcpUrl), { authProvider }));
  return { client, redirectUrl };
}

async function wholeLoop(mcpUrl, app, password) {
  const { client, redirectUrl } = await signIn(mcpUrl, password);
  const call = async (name, args) => {
    const res = await client.callTool({ name, arguments: args });
    const text = res.content.find((c) => c.type === "text").text;
    if (res.isError) throw new Error(`${name}: ${text}`);
    return { json: JSON.parse(text), image: res.content.find((c) => c.type === "image") };
  };
  const finish = async (id) => {
    for (;;) {
      const { json } = await call("job_status", { job_id: id });
      if (json.status === "succeeded") return json;
      if (json.status !== "queued" && json.status !== "running") throw new Error(JSON.stringify(json));
    }
  };

  const created = await call("apps_create", { name: app, template: "static", request_id: "remote-1" });
  await finish(created.json.job_id);
  const { json: conn } = await call("app_connect", { app });
  if (conn.ca_file) {
    const file = conn.ca_file.replace("~", homedir());
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, conn.ca_pem);
  }
  await sh(conn.clone_command, homedir());
  const work = join(homedir(), app);
  const push = async (title) => {
    const main = join(work, "src", "main.ts");
    writeFileSync(main, readFileSync(main, "utf8").replace(/<h1>.*<\/h1>/, `<h1>${title}</h1>`));
    await sh(`git -c user.name=a -c user.email=a@a commit -qam '${title}' && git push -q toolchest main`, work);
    const sha = (await sh("git rev-parse HEAD", work)).stdout.trim();
    const until = Date.now() + 60_000;
    for (;;) {
      const { json } = await call("app_sync_status", { app });
      if (json.syncedCommit === sha) return;
      if (Date.now() > until) throw new Error(`not synced: ${JSON.stringify(json)}`);
      await new Promise((r) => setTimeout(r, 300));
    }
  };
  await push("From far away");
  await push("Second push");
  const shot = await call("preview_screenshot", { app });
  const promoted = await call("app_promote", { app });
  await finish(promoted.json.job_id);
  const { liveUrl } = (await call("app_status", { app })).json;
  const page = await (await fetch(liveUrl)).text();
  const script = await (await fetch(new URL(/src="([^"]+\.js)"/.exec(page)[1], liveUrl))).text();
  await client.close();
  return {
    redirectUrl,
    liveUrl,
    screenshot: { ok: shot.json.ok, bytes: shot.image.data.length },
    live: script.includes("Second push"),
    caFile: conn.ca_file ?? null,
    caPem: conn.ca_pem ?? null,
    notes: conn.notes,
  };
}

async function untrusted(mcpUrl, app) {
  const reason = (err) => `${err.stderr ?? ""}${err.cause?.code ?? err.message}`;
  const outcome = (p) => p.then(() => "worked", reason);
  const base = new URL("/", mcpUrl).href;
  return {
    info: await outcome(fetch(`${base}api/info`)),
    mcp: await outcome(new Client({ name: "remote", version: "1" }).connect(new StreamableHTTPClientTransport(new URL(mcpUrl)))),
    git: await outcome(sh(`git ls-remote ${base}git/${app}.git`)),
    register: await outcome(fetch(`${base}register`, { method: "POST" })),
  };
}

const args = process.argv.slice(2);
console.log(JSON.stringify(args[0] === "--untrusted" ? await untrusted(args[1], args[2]) : await wholeLoop(...args)));
