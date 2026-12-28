import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { Actions, capture, CaptureTimeout, type CaptureResult } from "../../browser/capture.js";
import { allowedHosts, targetUrl } from "../../browser/url.js";
import { requireApp, ToolError, type McpContext } from "../context.js";
import { defineTool } from "../tool.js";
import { appArg } from "./runtime.js";

/** Most MCP clients give up on a call after 60 seconds; answer before that. */
const TOTAL_MS = 40_000;

const common = {
  app: appArg,
  target: z.enum(["preview", "live"]).default("preview").describe("preview runs main as pushed; live runs the last promote."),
  path: z.string().max(2000).default("/").describe('Path on the app\'s site, starting with "/", e.g. "/login?next=%2F".'),
  wait_ms: z.number().int().min(0).max(10_000).default(1000).describe("Wait after the page loads, before actions."),
  actions: Actions.optional().describe(
    'Up to 20 steps run after the wait, e.g. [{"click":"#start"},{"press":"ArrowLeft"},{"wait":500}]. Steps: click, fill+value, press, key_down, key_up (keys like "ArrowUp", " ", "Enter"), wait (ms, max 5000), mouse_click [x, y]. Preview only: actions on live could change live data.',
  ),
  session: z
    .string()
    .regex(/^[A-Za-z0-9_-]{1,40}$/, "letters, digits, _ and -, at most 40")
    .optional()
    .describe("Keep cookies and local storage under this name for 30 minutes, e.g. to stay logged in across calls."),
};

/** The text part of a capture: what went wrong, if anything. */
function summary(app: string, url: string, r: CaptureResult) {
  const consoleProblems = r.console.filter((m) => m.type === "error" || m.type === "warning");
  return {
    app,
    url,
    finalUrl: r.finalUrl,
    title: r.title,
    ok: r.errors.length === 0 && consoleProblems.length === 0 && r.failedRequests.length === 0 && r.blocked.length === 0,
    errors: r.errors,
    consoleErrors: consoleProblems,
    failedRequests: r.failedRequests,
    ...(r.blocked.length ? { blockedNavigations: r.blocked } : {}),
    consoleMessages: r.console.length,
  };
}

export function registerPreviewTools(server: McpServer, ctx: McpContext): void {
  const { apps, browser, browserSessions } = ctx.deps;

  /** Grant and state checks, then one capture (with the named session, if any). */
  async function run(
    a: { app: string; target: "preview" | "live"; path: string; wait_ms: number; actions?: z.infer<typeof Actions> | undefined; session?: string | undefined },
    extra: { viewport?: "desktop" | "mobile"; fullPage?: boolean; screenshot: boolean },
  ) {
    requireApp(ctx, a.app);
    if (a.target === "live" && a.actions?.length) {
      throw new ToolError("actions only work on the preview: clicks and form entries on live could change live data.");
    }
    const view = apps.get(a.app);
    if (!view) throw new ToolError(`App '${a.app}' no longer exists.`);
    if (view.status !== "running") throw new ToolError(`App '${a.app}' is ${view.status}. The owner can start it in App Toolchest.`);
    let url: string;
    try {
      url = targetUrl(view.urls, a.target, a.path);
    } catch (err) {
      throw new ToolError((err as Error).message);
    }
    const stored = a.session ? browserSessions.get(ctx.clientId, a.app, a.session) : undefined;
    const result = await capture(browser, {
      url,
      allowedHosts: allowedHosts(view.urls),
      waitMs: a.wait_ms,
      screenshot: extra.screenshot,
      ...(extra.viewport ? { viewport: extra.viewport } : {}),
      ...(extra.fullPage ? { fullPage: true } : {}),
      ...(a.actions ? { actions: a.actions } : {}),
      ...(stored ? { storageState: stored } : {}),
      timeoutMs: TOTAL_MS,
    }).catch((err: unknown) => {
      if (!(err instanceof CaptureTimeout)) throw err;
      throw new ToolError(
        `Stopped after ${TOTAL_MS / 1000} seconds: loading the page, the waits and the actions took too long together. Use fewer actions or shorter waits; app_logs may show why the page is slow.`,
      );
    });
    if (a.session && result.storageState) browserSessions.set(ctx.clientId, a.app, a.session, result.storageState);
    return { url, result };
  }

  defineTool(
    server,
    ctx,
    "preview_url",
    {
      title: "Preview and live URLs",
      description: "The app's preview URL (main as pushed) and live URL (last promote), to open or share with the user.",
      input: { app: appArg },
      annotations: { readOnlyHint: true },
    },
    ({ app }) => {
      requireApp(ctx, app);
      const view = apps.get(app);
      if (!view) throw new ToolError(`App '${app}' no longer exists.`);
      return Promise.resolve({
        app,
        previewUrl: view.urls.preview,
        liveUrl: view.urls.live,
        previewCommit: view.previewCommit,
        liveCommit: view.liveCommit,
      });
    },
  );

  defineTool(
    server,
    ctx,
    "preview_screenshot",
    {
      title: "Screenshot the app",
      description:
        "Load a page of the app in a headless browser and return a PNG screenshot plus console errors, uncaught page errors and failed requests. Use it to see what you built, after app_sync_status says synced. For an error check without the image, preview_console is cheaper. Only the app's own preview and live sites can be loaded.",
      input: {
        ...common,
        viewport: z.enum(["desktop", "mobile"]).default("desktop").describe("desktop 1280×800, mobile 390×844 with touch."),
        full_page: z.boolean().default(false).describe("Capture the whole scrollable page, not only the viewport."),
      },
      annotations: { readOnlyHint: true },
    },
    async (a): Promise<CallToolResult> => {
      const { url, result } = await run(a, { viewport: a.viewport, fullPage: a.full_page, screenshot: true });
      const text = { type: "text" as const, text: JSON.stringify(summary(a.app, url, result), null, 2) };
      return {
        content: result.png ? [{ type: "image", data: result.png.toString("base64"), mimeType: "image/png" }, text] : [text],
      };
    },
  );

  defineTool(
    server,
    ctx,
    "preview_console",
    {
      title: "Check the app for errors",
      description:
        "Load a page of the app in a headless browser and return console messages, uncaught page errors and failed requests, without a screenshot. A cheap check after each push; use preview_screenshot to see the page.",
      input: common,
      annotations: { readOnlyHint: true },
    },
    async (a) => {
      const { url, result } = await run(a, { screenshot: false });
      return { ...summary(a.app, url, result), console: result.console };
    },
  );
}
