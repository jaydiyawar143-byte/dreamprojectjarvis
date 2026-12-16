// ---------------------------------------------------------------------------
// Google OAuth — completing consent. The callback, as a service.
//
// This is the other half of `google-oauth-flow.ts`: that module starts consent
// (a PKCE pair and a single-use state row for the SESSION's user); this one
// finishes it. They share one lifecycle and now one home, so the route that
// receives the browser redirect holds no OAuth logic of its own.
//
// WHY IT IS NOT AN IntegrationCommandService COMMAND. The callback is a browser
// redirect from Google. It carries no bearer token and cannot: its only
// credentials are the single-use `state` it was started with and the code
// Google issued. A command takes an authenticated session's identity and runs
// its rate limit, standing and voice rules against it; here there is no session
// to take it from. Forcing it into that shape would mean inventing an identity
// from a query parameter, which is exactly what must not happen. So it is its
// own small service, with the same shared pieces underneath.
//
// WHERE THE IDENTITY COMES FROM. Only from the state row, which was created for
// an authenticated user by `startGoogleConsent` and is consumed here
// atomically. NOTHING in the query — not `userId`, not a tenant, not a redirect
// URI, not a scope — is read except `code`, `state` and `error`. The redirect
// URI used for the token exchange is the server's configuration, which is also
// what the state row recorded.
//
// WHAT IS PRESERVED, line for line from the route this replaced:
//   - single-use state: `consume` is atomic, so a replayed callback finds none;
//   - expiry: a state past STATE_TTL is refused (and, being consumed, is spent);
//   - PKCE: the code is exchanged with the verifier stored against the state;
//   - the identity floor: the grant must cover openid + email, else refused;
//   - the scope union, only ever additive and only for the SAME Google account;
//   - encrypted persistence: tokens go to the repository, which encrypts them.
//
// AUDIT, STATED PRECISELY. An outcome is audited only when the state resolved to
// a user: from that moment there is an authenticated identity to attribute it to
// (the one the state was created for). A callback that never got that far — no
// code or state, a state that is unknown, used or forged, a refused consent with
// no state — has NO identity, and writing an audit row would mean attributing it
// to nobody or to a guess. Those are written to the operational log instead,
// WITHOUT the code or the state, and are not audit rows. Audit rows carry
// counts and codes only: never a token, a code, an email or a scope list.
// ---------------------------------------------------------------------------

import type { IGoogleConnectionRepository, IOAuthStateRepository } from "@jarvis/core";
import {
  ACCOUNT_IDENTITY_SCOPES,
  GoogleOAuthError,
  exchangeCode,
  fetchUserInfo,
  grantCovers,
  type GoogleConfig,
} from "@jarvis/google-ads";

/** The part of the audit logger this needs. */
export interface CallbackAuditPort {
  log(entry: {
    userId: string;
    action: string;
    result: "success" | "failure";
    metadata?: Record<string, unknown>;
  }): Promise<void>;
}

export interface GoogleCallbackDeps {
  connections: IGoogleConnectionRepository;
  oauthStates: IOAuthStateRepository;
  /** The server's OAuth configuration, or null when unconfigured. */
  config: () => GoogleConfig | null;
  /** Absent: the outcome is logged operationally, as for an unattributed one. */
  audit?: CallbackAuditPort;
  /** Called after a connection is stored, so cached health is dropped. */
  onConnectionChanged?: (userId: string) => void;
  fetchImpl?: typeof fetch;
  now?: () => Date;
  /** Operational log sink. Booleans, counts and scope NAMES only. */
  log?: (line: Record<string, unknown>) => void;
}

/** Why a callback did not complete. Stable, and never carries input. */
export type CallbackFailure =
  | "not_configured"
  | "consent_declined"
  | "missing_parameters"
  | "state_invalid"
  | "state_expired"
  | "identity_scopes_missing"
  | "provider_authentication"
  | "provider_error";

export type CallbackOutcome =
  | { ok: true; userId: string; account: { email: string; scopes: string[] } }
  | { ok: false; status: number; code: string; message: string; reason: CallbackFailure; attributed: boolean };

/** What the browser sends back. Only these three are ever read. */
export interface CallbackQuery {
  error?: unknown;
  code?: unknown;
  state?: unknown;
}

/**
 * The stored scopes after a consent: the union for the SAME Google account, the
 * new grant alone for a different one. See the long note in the original route:
 * the token response is not guaranteed to enumerate previously granted scopes,
 * so replacing would erase a working grant from the record.
 */
export function unionGrantedScopes(
  existing: { googleAccountEmail: string; scopes: readonly string[]; revokedAt?: Date | null } | null,
  email: string,
  granted: readonly string[]
): string[] {
  return existing && existing.googleAccountEmail === email && !existing.revokedAt
    ? [...new Set([...existing.scopes, ...granted])]
    : [...granted];
}

const FAIL = {
  not_configured: { status: 503, code: "INTEGRATION_NOT_CONFIGURED", message: "Google integration is not configured on this server" },
  consent_declined: { status: 400, code: "INVALID_REQUEST", message: "Google authorization was not granted" },
  missing_parameters: { status: 400, code: "INVALID_REQUEST", message: "Missing authorization code or state" },
  state_invalid: { status: 400, code: "INVALID_REQUEST", message: "Invalid or already-used authorization state" },
  state_expired: { status: 400, code: "INVALID_REQUEST", message: "Authorization state has expired" },
} as const;

export class GoogleOAuthCallbackService {
  private readonly now: () => Date;
  private readonly log: (line: Record<string, unknown>) => void;

  constructor(private readonly deps: GoogleCallbackDeps) {
    this.now = deps.now ?? (() => new Date());
    this.log = deps.log ?? ((line) => console.log(JSON.stringify(line)));
  }

  async complete(query: CallbackQuery): Promise<CallbackOutcome> {
    const config = this.deps.config();
    if (!config) return this.unattributed("not_configured");

    // A user who declines consent comes back with ?error=access_denied.
    if (typeof query.error === "string") return this.unattributed("consent_declined");

    const code = typeof query.code === "string" ? query.code : null;
    const state = typeof query.state === "string" ? query.state : null;
    if (!code || !state) return this.unattributed("missing_parameters");

    // Single-use consumption. This both authenticates the callback and blocks
    // replay: the second attempt with the same state finds no row.
    const record = await this.deps.oauthStates.consume(state);
    if (!record) return this.unattributed("state_invalid");

    // From here the state names the authenticated user it was created for.
    const userId = record.userId;
    if (record.expiresAt.getTime() < this.now().getTime()) {
      return this.attributed(userId, "state_expired", FAIL.state_expired);
    }

    try {
      // PKCE: the verifier is the one stored against this state, never the query's.
      const tokens = await exchangeCode(config, code, record.codeVerifier, this.deps.fetchImpl as never);

      // IDENTITY IS THE FLOOR, not the Ads scope: one callback serves every
      // Google connection, and everything else is gated per service where used.
      const identityScopesRequested = grantCovers(tokens.scopes, ACCOUNT_IDENTITY_SCOPES);
      const diagnostics = {
        level: "info",
        event: "google_callback_identity",
        identityScopesRequested,
        accessTokenReceived: typeof tokens.accessToken === "string" && tokens.accessToken.length > 0,
        // Scope NAMES are not secrets and are the most useful field here.
        grantedScopeCount: tokens.scopes.length,
      };

      if (!identityScopesRequested) {
        this.log({
          ...diagnostics,
          level: "warn",
          identityResponseReceived: false,
          googleSubjectPresent: false,
          emailPresent: false,
          refusedBecause: "granted scopes do not cover openid + email",
          grantedScopes: tokens.scopes,
        });
        return this.attributed(userId, "identity_scopes_missing", {
          status: 403,
          code: "AUTHORIZATION_FAILED",
          message: `Google did not grant the account permissions needed to identify the connection. Required: ${ACCOUNT_IDENTITY_SCOPES.join(", ")}. Granted: ${tokens.scopes.join(", ") || "(none)"}.`,
        });
      }

      const { email, subjectPresent } = await fetchUserInfo(config, tokens.accessToken, this.deps.fetchImpl as never);
      this.log({
        ...diagnostics,
        identityResponseReceived: true,
        googleSubjectPresent: subjectPresent,
        emailPresent: email.length > 0,
      });

      // Incremental consent: additive, and only for the same account.
      const existing = await this.deps.connections.findByUser(userId);
      const stored = unionGrantedScopes(existing, email, tokens.scopes);

      // The repository encrypts both tokens; this is the last place they are plaintext.
      await this.deps.connections.save({
        userId,
        googleAccountEmail: email,
        scopes: stored,
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken,
        expiresAt: tokens.expiresAt,
      });

      const upgrade = Boolean(existing && existing.googleAccountEmail === email);
      this.log({
        level: "info",
        event: "google_connection_stored",
        scopesGranted: tokens.scopes.length,
        scopesStored: stored.length,
        scopesCarriedForward: stored.length - tokens.scopes.length,
        upgrade,
      });

      // The grant just changed: any cached health verdict is stale. Dropped, not
      // re-checked inline, because the person is mid-redirect.
      this.deps.onConnectionChanged?.(userId);

      await this.auditRow(userId, "success", { outcome: "connected", scopesGranted: tokens.scopes.length, scopesStored: stored.length, upgrade });
      return { ok: true, userId, account: { email, scopes: stored } };
    } catch (error) {
      if (error instanceof GoogleOAuthError) {
        const authentication = error.classified.code === "AUTHENTICATION_REQUIRED";
        return this.attributed(userId, authentication ? "provider_authentication" : "provider_error", {
          status: authentication ? 401 : 502,
          code: error.classified.code,
          // Already redacted by the Google error classifier.
          message: error.classified.message,
        });
      }
      return this.attributed(userId, "provider_error", {
        status: 502,
        code: "INTERNAL_ERROR",
        message: "Failed to complete Google authorization",
      });
    }
  }

  /** A failure with no authenticated identity: operational log only, no code, no state. */
  private unattributed(reason: keyof typeof FAIL): CallbackOutcome {
    this.log({ level: "warn", event: "google_callback_refused", reason });
    return { ok: false, ...FAIL[reason], reason, attributed: false };
  }

  /** A failure after the state resolved to a user: audited against that user. */
  private async attributed(
    userId: string,
    reason: CallbackFailure,
    answer: { status: number; code: string; message: string }
  ): Promise<CallbackOutcome> {
    await this.auditRow(userId, "failure", { outcome: reason, code: answer.code });
    return { ok: false, ...answer, reason, attributed: true };
  }

  /** Counts and codes only. A failed write never changes the answer. */
  private async auditRow(userId: string, result: "success" | "failure", metadata: Record<string, unknown>): Promise<void> {
    if (!this.deps.audit) return;
    try {
      await this.deps.audit.log({
        userId,
        action: "integration.oauthCallback",
        result,
        metadata: { integration: "google", source: "oauth_callback", ...metadata },
      });
    } catch {
      // The connection (or the refusal) already happened; reporting a failure
      // for a lost audit row would only provoke a retry with a spent state.
    }
  }
}
