import express from "express";
import { mcpAuthRouter } from "@modelcontextprotocol/sdk/server/auth/router.js";
import type { Config } from "../config.js";
import type { OAuthProvider } from "./provider.js";

/** Paths the SDK's Express auth router serves; everything else goes to Hono. */
const OAUTH_PATHS = ["/authorize", "/token", "/register", "/revoke"];
const OAUTH_PREFIXES = ["/.well-known/oauth-authorization-server", "/.well-known/oauth-protected-resource"];

export function isOAuthPath(pathname: string): boolean {
  return OAUTH_PATHS.includes(pathname) || OAUTH_PREFIXES.some((p) => pathname === p || pathname.startsWith(`${p}/`));
}

/** The MCP endpoint URL: the OAuth "resource" tokens are issued for. */
export function mcpResourceUrl(config: Pick<Config, "publicUrl">): URL {
  return new URL(`${config.publicUrl}/mcp`);
}

/** URL of the protected-resource metadata, for the 401 `WWW-Authenticate` header on /mcp. */
export function resourceMetadataUrl(config: Pick<Config, "publicUrl">): string {
  return `${config.publicUrl}/.well-known/oauth-protected-resource/mcp`;
}

/**
 * Express app with the MCP SDK's OAuth endpoints: metadata, dynamic client
 * registration, authorize, token and revoke.
 */
export function createOAuthApp(provider: OAuthProvider, config: Pick<Config, "publicUrl">): express.Express {
  const app = express();
  // Behind the host Caddy every request comes from loopback with X-Forwarded-For.
  app.set("trust proxy", "loopback");
  app.disable("x-powered-by");
  app.use(
    mcpAuthRouter({
      provider,
      issuerUrl: new URL(config.publicUrl),
      resourceServerUrl: mcpResourceUrl(config),
      resourceName: "App Toolchest",
      scopesSupported: ["mcp"],
    }),
  );
  return app;
}
