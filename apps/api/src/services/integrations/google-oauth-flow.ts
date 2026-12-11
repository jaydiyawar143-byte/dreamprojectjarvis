// ---------------------------------------------------------------------------
// Google OAuth — the two operations the command service and the legacy
// /api/v1/google routes both performed, written ONCE.
//
// Before Phase 2A, `POST /google/connect` and the `connect` command each
// created a PKCE pair and a state row and built the consent URL, and
// `POST /google/disconnect` and the `disconnect` command each revoked the token
// and the stored connection. Two copies of a security flow drift: the next fix
// would land in one. These are the only implementations now.
//
// WHAT STAYS WHERE IT WAS. The OAuth CALLBACK is not here: it is reached by a
// browser redirect with no bearer token, authenticated by the single-use state
// row, and it exchanges the code, validates the granted scopes and stores the
// encrypted tokens. That is a different operation with different inputs, and it
// stays in `routes/google-auth.ts`. It reads the state this module created.
//
// WHAT THIS PRESERVES, by construction:
//   - PKCE: a fresh verifier per consent; only its S256 challenge is sent.
//   - Single-use, user-bound, expiring state: the row names the initiating user
//     and expires after STATE_TTL_MS; the callback consumes it atomically.
//   - A server-controlled redirect URI: taken from configuration, never input.
//   - Incremental scope union: the caller names the scopes; \`buildAuthUrl\`
//     sends include_granted_scopes=true.
//   - Best-effort revocation at Google, and local revocation regardless.
// Nothing here returns a token, a verifier or a secret.
// ---------------------------------------------------------------------------

import type { IGoogleConnectionRepository, IOAuthStateRepository } from "@jarvis/core";
import { buildAuthUrl, createPkcePair, createState, revokeToken, type GoogleConfig } from "@jarvis/google-ads";

/** Consent must be completed promptly; a stale state is not honoured. */
export const GOOGLE_OAUTH_STATE_TTL_MS = 10 * 60 * 1000;

export interface StartGoogleConsentInput {
  config: GoogleConfig;
  oauthStates: IOAuthStateRepository;
  /** The authenticated session's user. Never a request value. */
  userId: string;
  /** Scopes to request. Omitted: the module's own required set (Google Ads, read-only). */
  scopes?: readonly string[];
  now?: () => Date;
}

/**
 * Creates the single-use state row and returns the consent URL. The URL carries
 * the client id and the PKCE CHALLENGE (a hash) — never the verifier or the
 * client secret.
 */
export async function startGoogleConsent(input: StartGoogleConsentInput): Promise<{ authUrl: string }> {
  const { codeVerifier, codeChallenge } = createPkcePair();
  const state = createState();
  const now = input.now ?? (() => new Date());

  await input.oauthStates.create({
    state,
    userId: input.userId,
    codeVerifier,
    redirectUri: input.config.redirectUri,
    expiresAt: new Date(now().getTime() + GOOGLE_OAUTH_STATE_TTL_MS),
  });

  return {
    authUrl: buildAuthUrl({
      config: input.config,
      state,
      codeChallenge,
      ...(input.scopes ? { scopes: [...input.scopes] } : {}),
    }),
  };
}

export interface RevokeGoogleInput {
  connections: IGoogleConnectionRepository;
  config: GoogleConfig | null;
  userId: string;
  fetchImpl?: typeof fetch;
}

export type RevokeGoogleResult = { disconnected: false } | { disconnected: true; revokedAtGoogle: boolean };

/**
 * Revokes the user's Google grant: best effort at Google, always locally. A
 * network blip must not leave a person unable to disconnect a credential they
 * asked us to stop holding.
 */
export async function revokeGoogleConnection(input: RevokeGoogleInput): Promise<RevokeGoogleResult> {
  const credentials = await input.connections.getCredentials(input.userId);
  if (!credentials) return { disconnected: false };

  let revokedAtGoogle = false;
  if (input.config) {
    revokedAtGoogle = await revokeToken(input.config, credentials.refreshToken, input.fetchImpl as never);
  }
  await input.connections.revoke(input.userId);
  return { disconnected: true, revokedAtGoogle };
}
