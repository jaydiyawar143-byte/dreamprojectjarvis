// ---------------------------------------------------------------------------
// Sprint 5.2 — Google OAuth connection API
//
//   GET    /api/v1/google/status       is Google configured / connected?
//   POST   /api/v1/google/connect      begin consent, returns the Google URL
//   GET    /api/v1/google/callback     consent redirect target
//   POST   /api/v1/google/disconnect   revoke at Google and locally
//
// Security:
//  - Every route except the callback requires a bearer token and is scoped to
//    req.auth.userId. A user can only ever act on their OWN connection; no
//    route accepts a userId parameter.
//  - The callback is reached by a browser redirect and therefore cannot carry
//    the bearer token. It is authenticated by the single-use `state` row
//    instead, which was created against the initiating user and is consumed
//    atomically — a replayed code finds no state and is rejected.
//  - The redirect URI is read from server configuration, never from the
//    request, so a caller cannot point the authorization code at another host.
//  - Responses carry booleans, the connected account email, and granted scope
//    names. No access token, refresh token, client secret, developer token or
//    authorization code is ever serialised to the client.
// ---------------------------------------------------------------------------

import { Router } from "express";
import type { Response } from "express";
import { createAuthMiddleware, type AuthenticatedRequest } from "../middleware/auth.js";
import { asyncHandler } from "../middleware/error-handler.js";
import type { Container } from "../services/container.js";
import type {
  IGoogleConnectionRepository,
  IOAuthStateRepository,
  IntegrationCommandContext,
  IntegrationCommandInput,
  IntegrationCommandResult,
} from "@jarvis/core";
import { startGoogleConsent, revokeGoogleConnection } from "../services/integrations/google-oauth-flow.js";
import { GoogleOAuthCallbackService, type CallbackAuditPort } from "../services/integrations/google-oauth-callback.js";
import { STATUS_FOR } from "./integrations.js";
import {
  createGoogleOAuthConfig,
  isGoogleOAuthConfigured,
  googleOAuthPresence,
  type GoogleConfig,
} from "@jarvis/google-ads";


export interface GoogleAuthDeps {
  connections: IGoogleConnectionRepository;
  oauthStates: IOAuthStateRepository;
  /** Injected in tests. Absent means "read from the environment". */
  config?: GoogleConfig;
  /**
   * Phase 2A — the integration command service. When bound (it always is in the
   * running API), `/connect` and `/disconnect` are thin adapters over its
   * `connect` and `disconnect` commands, so they carry the same rate limit,
   * audit row and voice refusal as the Integration Center. Absent (a bare test
   * harness): they call the same shared OAuth implementation directly. There is
   * no second implementation either way.
   */
  commands?: { execute(input: IntegrationCommandInput, context: IntegrationCommandContext): Promise<IntegrationCommandResult> };
  /**
   * Called after a connection is stored or updated, so cached health can be
   * invalidated. Optional: the OAuth flow must not depend on health existing.
   */
  onConnectionChanged?: (userId: string) => void;
  /**
   * Phase 2A.1 — where the callback's audit rows go (the container's audit
   * logger in the running API). Absent: the outcome is logged operationally.
   */
  audit?: CallbackAuditPort;
  fetchImpl?: typeof fetch;
  now?: () => Date;
}

function ok(res: Response, data: unknown, status = 200): void {
  res.status(status).json({ success: true, data, timestamp: new Date().toISOString() });
}

function fail(res: Response, status: number, code: string, message: string): void {
  res.status(status).json({
    success: false,
    error: { code, message },
    timestamp: new Date().toISOString(),
  });
}

export function createGoogleAuthRouter(container: Container, deps: GoogleAuthDeps): Router {
  const router = Router();
  const requireAuth = createAuthMiddleware(container.tokenService);
  const now = deps.now ?? (() => new Date());

  /**
   * Resolves config lazily so an unconfigured deployment still serves /status.
   *
   * OAUTH PREDICATE, NOT THE ADS ONE. This used to call `isGoogleConfigured()`,
   * which additionally requires `GOOGLE_ADS_DEVELOPER_TOKEN` — a variable that
   * only the Ads API needs and that nothing in this router touches (nothing
   * here reads `developerToken` at all). The effect was that a deployment with
   * a perfectly good OAuth client reported `configured: false` on /status and
   * refused /connect, while the error text told the user to set the three
   * variables they had already set. There was no way to act on that message.
   *
   * `build-write-service.ts` and the Workspace wiring in `container.ts` already
   * made this correction for the same reason; the connection API itself was
   * left behind. Gmail, Drive and Calendar need no developer token, and neither
   * does the token exchange, which reads only clientId, clientSecret and
   * redirectUri.
   *
   * An Ads-specific caller still goes through `createGoogleConfig`, which
   * demands a real developer token, so nothing here weakens the Ads path.
   */
  const resolveConfig = (): GoogleConfig | null => {
    if (deps.config) return deps.config;
    if (!isGoogleOAuthConfigured()) return null;
    try {
      return createGoogleOAuthConfig();
    } catch {
      return null;
    }
  };

  // The callback, as a service: this route only hands it what the browser sent.
  const callbacks = new GoogleOAuthCallbackService({
    connections: deps.connections,
    oauthStates: deps.oauthStates,
    config: resolveConfig,
    ...(deps.audit ? { audit: deps.audit } : {}),
    ...(deps.onConnectionChanged ? { onConnectionChanged: deps.onConnectionChanged } : {}),
    ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
    now,
  });

  /** The command context, from the authenticated session only. */
  function commandContext(req: AuthenticatedRequest): IntegrationCommandContext {
    return {
      userId: req.auth!.userId,
      ...(req.auth!.role ? { role: req.auth!.role } : {}),
      source: "frontend",
      ...((req as { traceId?: string }).traceId ? { traceId: (req as { traceId?: string }).traceId! } : {}),
    };
  }

  /** A failed command as this router's envelope, keeping its legacy code for "not configured". */
  function failFromCommand(res: Response, result: Extract<IntegrationCommandResult, { ok: false }>): void {
    const code = result.code === "NOT_CONFIGURED" ? "INTEGRATION_NOT_CONFIGURED" : result.code;
    fail(res, STATUS_FOR[result.code] ?? 500, code, result.message);
  }

  // -------------------------------------------------------------------------
  // GET /status
  // -------------------------------------------------------------------------
  router.get("/status", requireAuth, asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
    if (!req.auth) return fail(res, 401, "AUTHENTICATION_REQUIRED", "Authentication required");

    const configured = resolveConfig() !== null;
    const connection = await deps.connections.findByUser(req.auth.userId);

    // Booleans and non-secret identifiers only.
    ok(res, {
      configured,
      // Which OAuth variables the RUNNING PROCESS received. Booleans only —
      // never a value, a length or a fragment. This is here because
      // `configured: false` alone cannot distinguish "nothing is set" from
      // "one of the three is missing" from "the process started before the
      // file was saved", and those have completely different remedies.
      ...googleOAuthPresence(),
      connected: connection !== null,
      account: connection
        ? {
            email: connection.googleAccountEmail,
            scopes: connection.scopes,
            connectedAt: connection.connectedAt.toISOString(),
            expiresAt: connection.expiresAt.toISOString(),
          }
        : null,
    });
  }));

  // -------------------------------------------------------------------------
  // POST /connect
  // -------------------------------------------------------------------------
  router.post("/connect", requireAuth, asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
    if (!req.auth) return fail(res, 401, "AUTHENTICATION_REQUIRED", "Authentication required");

    const config = resolveConfig();
    if (!config) {
      return fail(
        res,
        503,
        "INTEGRATION_NOT_CONFIGURED",
        "Google integration is not configured on this server"
      );
    }

    // The identity is the verified session's, never the request's.
    if (deps.commands) {
      const result = await deps.commands.execute({ command: "connect", integration: "google" }, commandContext(req));
      if (!result.ok) return failFromCommand(res, result);
      const authUrl = (result.data as { authUrl?: string } | null)?.authUrl;
      if (!authUrl) return fail(res, 500, "INTERNAL_ERROR", "The connection could not be started");
      return ok(res, { authUrl });
    }

    // The URL contains client_id and the PKCE CHALLENGE (a hash), never the
    // verifier or the client secret, so it is safe to hand to the browser.
    ok(res, await startGoogleConsent({ config, oauthStates: deps.oauthStates, userId: req.auth.userId, now }));
  }));

  // -------------------------------------------------------------------------
  // GET /callback
  // -------------------------------------------------------------------------
  router.get("/callback", asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
    // Only code, state and error are read, and only by the callback service. The
    // identity is the one the state was created for; no query value names a user,
    // a tenant, a redirect URI or a scope.
    const outcome = await callbacks.complete({
      error: req.query.error,
      code: req.query.code,
      state: req.query.state,
    });
    if (!outcome.ok) return fail(res, outcome.status, outcome.code, outcome.message);
    ok(res, { connected: true, account: outcome.account });
  }));

  // -------------------------------------------------------------------------
  // POST /disconnect
  // -------------------------------------------------------------------------
  router.post("/disconnect", requireAuth, asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
    if (!req.auth) return fail(res, 401, "AUTHENTICATION_REQUIRED", "Authentication required");

    if (deps.commands) {
      const result = await deps.commands.execute({ command: "disconnect", integration: "google" }, commandContext(req));
      if (!result.ok) return failFromCommand(res, result);
      const data = (result.data ?? {}) as { disconnected?: boolean; revokedAtGoogle?: boolean };
      return data.disconnected
        ? ok(res, { disconnected: true, revokedAtGoogle: data.revokedAtGoogle === true })
        : ok(res, { disconnected: false, reason: "No active Google connection" });
    }

    // Best effort at Google; local revocation always happens, so a network blip
    // never leaves the user unable to disconnect a credential they asked us to
    // stop holding.
    const revoked = await revokeGoogleConnection({
      connections: deps.connections,
      config: resolveConfig(),
      userId: req.auth.userId,
      ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
    });
    ok(
      res,
      revoked.disconnected
        ? { disconnected: true, revokedAtGoogle: revoked.revokedAtGoogle }
        : { disconnected: false, reason: "No active Google connection" }
    );
  }));

  return router;
}
