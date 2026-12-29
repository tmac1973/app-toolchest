import { spawn } from "node:child_process";
import { PassThrough, Readable, type Writable } from "node:stream";
import { Hono } from "hono";
import type { AppEnv } from "../http/context.js";
import { gitAuthorized } from "./auth.js";
import { gitEnv } from "./git.js";
import type { RepoStore } from "./repos.js";

/** Smart-HTTP endpoints only; the dumb protocol is not served. */
const ALLOWED: { method: string; path: RegExp; service?: string }[] = [
  { method: "GET", path: /^\/info\/refs$/ },
  { method: "POST", path: /^\/git-upload-pack$/ },
  { method: "POST", path: /^\/git-receive-pack$/ },
];
const SERVICES = new Set(["git-upload-pack", "git-receive-pack"]);

export interface GitHttpOptions {
  repos: RepoStore;
  /** Called after a successful receive-pack (a push). Must not throw. */
  onPush: (app: string) => void;
}

interface CgiResponse {
  status: number;
  headers: Headers;
  body: Readable;
}

/**
 * Give git the request's body. Resolves when it has all of it, or wants no
 * more. If the client goes away, git gets a cut-off request and changes nothing.
 */
function feed(input: Readable, stdin: Writable): Promise<void> {
  return new Promise((resolve) => {
    input.once("end", resolve);
    input.once("error", () => {
      stdin.destroy();
      resolve();
    });
    // git may stop reading early, e.g. on a protocol error; the response says why.
    stdin.on("error", () => {});
    stdin.once("close", () => {
      input.resume();
      resolve();
    });
    input.pipe(stdin);
  });
}

/**
 * Spawn `git http-backend` and parse its CGI response headers; the body streams.
 * git sends the headers before it has read the request. They are held back
 * until it has: a proxy such as our Caddy takes an early answer as the final
 * one and cuts off the rest of a large push.
 */
function runHttpBackend(
  env: NodeJS.ProcessEnv,
  input: ReadableStream<Uint8Array> | null,
  onExit: (code: number | null, stderr: string) => void,
): Promise<CgiResponse> {
  const child = spawn("git", ["http-backend"], { env, stdio: ["pipe", "pipe", "pipe"] });
  let stderr = "";
  child.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
  child.on("close", (code) => onExit(code, stderr));

  const received = feed(input ? Readable.fromWeb(input as import("node:stream/web").ReadableStream) : Readable.from([]), child.stdin);

  return new Promise((resolve, reject) => {
    let buf = Buffer.alloc(0);
    let done = false;
    const onData = (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      let end = buf.indexOf("\r\n\r\n");
      let sepLen = 4;
      if (end === -1) {
        end = buf.indexOf("\n\n");
        sepLen = 2;
      }
      if (end === -1) return;
      done = true;
      child.stdout.off("data", onData);

      const headers = new Headers();
      let status = 200;
      for (const line of buf.subarray(0, end).toString("latin1").split(/\r?\n/)) {
        const idx = line.indexOf(":");
        if (idx === -1) continue;
        const key = line.slice(0, idx).trim();
        const value = line.slice(idx + 1).trim();
        if (key.toLowerCase() === "status") status = Number.parseInt(value, 10) || 500;
        else headers.append(key, value);
      }
      const body = new PassThrough();
      body.write(buf.subarray(end + sepLen));
      child.stdout.pipe(body);
      void received.then(() => resolve({ status, headers, body }));
    };
    child.stdout.on("data", onData);
    child.on("error", (err) => {
      if (!done) reject(err);
    });
    child.on("close", (code) => {
      if (!done) reject(new Error(`git http-backend exited (${code}) without a response: ${stderr.trim()}`));
    });
  });
}

/** `/git/<app>.git/...` served by `git http-backend`, with per-app token auth. */
export function gitHttpRoutes(opts: GitHttpOptions): Hono<AppEnv> {
  const routes = new Hono<AppEnv>();

  routes.all("/git/*", async (c) => {
    const match = /^\/git\/([a-z][a-z0-9-]*[a-z0-9])\.git(\/.*)$/.exec(c.req.path);
    if (!match) return c.text("Not found", 404);
    const [, app, rest] = match as unknown as [string, string, string];

    if (!gitAuthorized(c.var.deps.db, app, c.req.header("authorization"))) {
      return c.text("Authentication required: use a git token for this app as the password.", 401, {
        "WWW-Authenticate": 'Basic realm="toolchest"',
      });
    }
    if (!opts.repos.exists(app)) return c.text("Not found", 404);

    const allowed = ALLOWED.some((a) => a.method === c.req.method && a.path.test(rest));
    const service = c.req.query("service");
    if (!allowed || (rest === "/info/refs" && (!service || !SERVICES.has(service)))) {
      return c.text("Only the smart HTTP protocol is supported.", 404);
    }

    const isPush = c.req.method === "POST" && rest === "/git-receive-pack";
    const env = gitEnv({
      GIT_PROJECT_ROOT: opts.repos.root,
      GIT_HTTP_EXPORT_ALL: "1",
      PATH_INFO: `/${app}.git${rest}`,
      QUERY_STRING: new URL(c.req.url).search.slice(1),
      REQUEST_METHOD: c.req.method,
      CONTENT_TYPE: c.req.header("content-type") ?? "",
      REMOTE_USER: "toolchest",
      REMOTE_ADDR: "127.0.0.1",
      ...(c.req.header("content-length") ? { CONTENT_LENGTH: c.req.header("content-length")! } : {}),
      ...(c.req.header("content-encoding") ? { HTTP_CONTENT_ENCODING: c.req.header("content-encoding")! } : {}),
      ...(c.req.header("git-protocol") ? { GIT_PROTOCOL: c.req.header("git-protocol")! } : {}),
    });

    const res = await runHttpBackend(env, c.req.method === "POST" ? c.req.raw.body : null, (code, stderr) => {
      if (code !== 0) console.warn(`[git] http-backend for ${app}${rest} exited ${code}: ${stderr.trim()}`);
      else if (isPush) opts.onPush(app);
    });
    return new Response(Readable.toWeb(res.body) as ReadableStream, { status: res.status, headers: res.headers });
  });

  return routes;
}
