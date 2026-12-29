import { randomUUID } from "node:crypto";
import type { Response } from "express";
import { and, eq, gt, isNull, or } from "drizzle-orm";
import type { OAuthRegisteredClientsStore } from "@modelcontextprotocol/sdk/server/auth/clients.js";
import { InvalidGrantError, InvalidTargetError, InvalidTokenError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import type { AuthorizationParams, OAuthServerProvider } from "@modelcontextprotocol/sdk/server/auth/provider.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import type {
  OAuthClientInformationFull,
  OAuthTokenRevocationRequest,
  OAuthTokens,
} from "@modelcontextprotocol/sdk/shared/auth.js";
import { audit } from "../audit.js";
import { open, randomToken, seal, sha256, type SecretKey } from "../crypto.js";
import type { Db } from "../db/index.js";
import { oauthClients, oauthCodes, oauthTokens } from "../db/schema.js";
import { revokeGitTokensForClient } from "../git/tokens.js";
import { setGrants, type ClientGrants } from "./grants.js";

const ACCESS_TTL_S = 60 * 60;
const REFRESH_TTL_S = 30 * 24 * 60 * 60;
const CODE_TTL_MS = 10 * 60 * 1000;
const PENDING_TTL_MS = 15 * 60 * 1000;

/** An authorization request waiting for the owner's decision on the consent page. */
export interface PendingAuthorization {
  id: string;
  client: OAuthClientInformationFull;
  params: AuthorizationParams;
  createdAt: number;
}

export interface OAuthProviderOptions {
  db: Db;
  secretKey: SecretKey;
  /** The MCP endpoint URL; tokens are issued for this resource only. */
  resourceUrl: URL;
  /** Where `authorize` sends the browser to ask the owner. */
  consentPath: string;
}

/**
 * OAuth 2.1 authorization server for MCP clients, backed by SQLite.
 * Tokens are opaque random strings stored as SHA-256 hashes.
 */
export class OAuthProvider implements OAuthServerProvider {
  private readonly pending = new Map<string, PendingAuthorization>();

  constructor(private readonly o: OAuthProviderOptions) {}

  get clientsStore(): OAuthRegisteredClientsStore {
    const { db, secretKey } = this.o;
    return {
      getClient: (clientId: string) => {
        const row = db.select().from(oauthClients).where(eq(oauthClients.clientId, clientId)).get();
        if (!row) return undefined;
        const info = { ...(row.metadata as OAuthClientInformationFull) };
        // The SDK compares secrets in plaintext, so confidential client secrets are sealed, not hashed.
        if (row.clientSecretHash) info.client_secret = open(secretKey, row.clientSecretHash);
        return info;
      },
      registerClient: (client) => {
        const full = client as OAuthClientInformationFull;
        const { client_secret, ...metadata } = full;
        db.insert(oauthClients)
          .values({
            clientId: full.client_id,
            clientSecretHash: client_secret ? seal(secretKey, client_secret) : null,
            clientName: full.client_name ?? null,
            redirectUris: full.redirect_uris.map(String),
            metadata: metadata as Record<string, unknown>,
          })
          .run();
        audit(db, "anonymous", "oauth.register", undefined, {
          clientId: full.client_id,
          name: full.client_name ?? null,
        });
        return full;
      },
    };
  }

  /** Park the request and send the browser to the consent page. */
  authorize(client: OAuthClientInformationFull, params: AuthorizationParams, res: Response): Promise<void> {
    if (params.resource && !this.isOurResource(params.resource)) {
      throw new InvalidTargetError(`This server only issues tokens for ${this.o.resourceUrl.href}`);
    }
    this.sweep();
    const id = randomUUID();
    this.pending.set(id, { id, client, params, createdAt: Date.now() });
    res.redirect(302, `${this.o.consentPath}?request=${id}`);
    return Promise.resolve();
  }

  getPending(id: string): PendingAuthorization | undefined {
    this.sweep();
    return this.pending.get(id);
  }

  /** The owner approved: store the grants, issue a code, return where to send the browser. */
  approve(id: string, selected: ClientGrants): string {
    const req = this.takePending(id);
    setGrants(this.o.db, req.client.client_id, selected);
    const code = randomToken(32);
    this.o.db
      .insert(oauthCodes)
      .values({
        codeHash: sha256(code),
        clientId: req.client.client_id,
        redirectUri: req.params.redirectUri,
        codeChallenge: req.params.codeChallenge,
        scopes: req.params.scopes ?? [],
        resource: req.params.resource?.href ?? null,
        expiresAt: new Date(Date.now() + CODE_TTL_MS),
      })
      .run();
    audit(this.o.db, "admin", "oauth.approve", undefined, {
      clientId: req.client.client_id,
      createApps: selected.createApps,
      apps: [...selected.apps],
    });
    return redirectWith(req.params.redirectUri, { code, state: req.params.state });
  }

  /** The owner denied: return the error redirect. */
  deny(id: string): string {
    const req = this.takePending(id);
    audit(this.o.db, "admin", "oauth.deny", undefined, { clientId: req.client.client_id });
    return redirectWith(req.params.redirectUri, {
      error: "access_denied",
      error_description: "The owner denied access",
      state: req.params.state,
    });
  }

  challengeForAuthorizationCode(client: OAuthClientInformationFull, code: string): Promise<string> {
    return Promise.resolve(this.findCode(client, code).codeChallenge);
  }

  exchangeAuthorizationCode(
    client: OAuthClientInformationFull,
    code: string,
    _codeVerifier?: string,
    redirectUri?: string,
    resource?: URL,
  ): Promise<OAuthTokens> {
    // PKCE was already checked by the SDK's token handler against challengeForAuthorizationCode.
    const row = this.findCode(client, code);
    if (redirectUri && redirectUri !== row.redirectUri) throw new InvalidGrantError("redirect_uri does not match");
    if (resource && row.resource && resource.href !== row.resource) {
      throw new InvalidTargetError("resource does not match the authorization request");
    }
    // Codes are single-use.
    this.o.db.delete(oauthCodes).where(eq(oauthCodes.codeHash, row.codeHash)).run();
    return Promise.resolve(this.issueTokens(client.client_id, row.scopes, row.resource));
  }

  exchangeRefreshToken(
    client: OAuthClientInformationFull,
    refreshToken: string,
    _scopes?: string[],
    resource?: URL,
  ): Promise<OAuthTokens> {
    const row = this.liveToken(refreshToken, "refresh");
    if (!row || row.clientId !== client.client_id) throw new InvalidGrantError("Invalid or expired refresh token");
    if (resource && row.resource && resource.href !== row.resource) {
      throw new InvalidTargetError("resource does not match the original grant");
    }
    // Rotate: the old refresh token is spent.
    this.o.db.update(oauthTokens).set({ revokedAt: new Date() }).where(eq(oauthTokens.id, row.id)).run();
    return Promise.resolve(this.issueTokens(client.client_id, row.scopes, row.resource));
  }

  verifyAccessToken(token: string): Promise<AuthInfo> {
    const row = this.liveToken(token, "access");
    if (!row) return Promise.reject(new InvalidTokenError("Invalid or expired access token"));
    this.o.db.update(oauthClients).set({ lastUsedAt: new Date() }).where(eq(oauthClients.clientId, row.clientId)).run();
    return Promise.resolve({
      token,
      clientId: row.clientId,
      scopes: row.scopes,
      expiresAt: Math.floor(row.expiresAt.getTime() / 1000),
      ...(row.resource ? { resource: new URL(row.resource) } : {}),
    });
  }

  /**
   * A client gives up one of its own tokens. Giving up the refresh token is signing out, so the client's
   * access tokens end with it (RFC 7009 section 2.1). Giving up an access token leaves the refresh token alone.
   */
  revokeToken(client: OAuthClientInformationFull, request: OAuthTokenRevocationRequest): Promise<void> {
    const refresh = this.liveToken(request.token, "refresh");
    const given = eq(oauthTokens.tokenHash, sha256(request.token));
    this.o.db
      .update(oauthTokens)
      .set({ revokedAt: new Date() })
      .where(
        and(
          // Also what keeps a client from revoking another client's tokens.
          eq(oauthTokens.clientId, client.client_id),
          isNull(oauthTokens.revokedAt),
          refresh?.clientId === client.client_id ? or(given, eq(oauthTokens.kind, "access")) : given,
        ),
      )
      .run();
    return Promise.resolve();
  }

  /** Remove a client entirely: its tokens, codes and grants go with it, and its git tokens stop working. */
  revokeClient(clientId: string, actor: string): void {
    revokeGitTokensForClient(this.o.db, clientId);
    this.o.db.delete(oauthClients).where(eq(oauthClients.clientId, clientId)).run();
    audit(this.o.db, actor, "oauth.revoke_client", undefined, { clientId });
  }

  private issueTokens(clientId: string, scopes: string[], resource: string | null): OAuthTokens {
    const access = `tco_${randomToken(32)}`;
    const refresh = `tcr_${randomToken(32)}`;
    const now = Date.now();
    this.o.db
      .insert(oauthTokens)
      .values([
        {
          tokenHash: sha256(access),
          kind: "access",
          clientId,
          scopes,
          resource,
          expiresAt: new Date(now + ACCESS_TTL_S * 1000),
        },
        {
          tokenHash: sha256(refresh),
          kind: "refresh",
          clientId,
          scopes,
          resource,
          expiresAt: new Date(now + REFRESH_TTL_S * 1000),
        },
      ])
      .run();
    return {
      access_token: access,
      token_type: "Bearer",
      expires_in: ACCESS_TTL_S,
      refresh_token: refresh,
      ...(scopes.length ? { scope: scopes.join(" ") } : {}),
    };
  }

  private liveToken(token: string, kind: "access" | "refresh") {
    return this.o.db
      .select()
      .from(oauthTokens)
      .where(
        and(
          eq(oauthTokens.tokenHash, sha256(token)),
          eq(oauthTokens.kind, kind),
          isNull(oauthTokens.revokedAt),
          gt(oauthTokens.expiresAt, new Date()),
        ),
      )
      .get();
  }

  private findCode(client: OAuthClientInformationFull, code: string) {
    const row = this.o.db
      .select()
      .from(oauthCodes)
      .where(and(eq(oauthCodes.codeHash, sha256(code)), gt(oauthCodes.expiresAt, new Date())))
      .get();
    if (!row || row.clientId !== client.client_id) throw new InvalidGrantError("Invalid or expired authorization code");
    return row;
  }

  private takePending(id: string): PendingAuthorization {
    const req = this.getPending(id);
    if (!req) throw new InvalidGrantError("This authorization request has expired. Start the connection again.");
    this.pending.delete(id);
    return req;
  }

  private isOurResource(resource: URL): boolean {
    const strip = (u: URL) => u.href.replace(/#.*$/, "").replace(/\/$/, "");
    return strip(resource) === strip(this.o.resourceUrl);
  }

  private sweep(): void {
    const cutoff = Date.now() - PENDING_TTL_MS;
    for (const [id, p] of this.pending) if (p.createdAt < cutoff) this.pending.delete(id);
  }
}

function redirectWith(uri: string, params: Record<string, string | undefined>): string {
  const url = new URL(uri);
  for (const [k, v] of Object.entries(params)) if (v !== undefined) url.searchParams.set(k, v);
  return url.href;
}
