// Phase 15 — the marketing workspace's shapes, from the browser-safe entry
// point (never the package barrel, which reaches Node-only modules).
import type {
  CampaignWorkspaceView,
  ContentItemView,
  MarketingCampaignView,
  MarketingChannel,
  MarketingRecommendationSet,
  MarketingReportSummary,
  MarketingReportView,
  MarketingResearchSummary,
  MarketingResearchView,
  PublishParams,
  PublishPreparation,
  PublishResolution,
} from "@jarvis/core/marketing";
// Phase 18.4 — workflow planning's shapes, from its browser-safe entry point.
import type { DraftIssue, DraftListPage, DraftView, PlanningMatchView } from "@jarvis/core/automation-planning";

const API_BASE = process.env.NEXT_PUBLIC_API_URL || "http://localhost:3001/api/v1";

export interface ApiError {
  code: string;
  message: string;
  details?: Record<string, unknown>;
  /** Phase 18.4 — why a draft was refused: one entry per problem, with where it is. */
  issues?: DraftIssue[];
}

export interface ApiResponse<T = unknown> {
  success: boolean;
  data?: T;
  error?: ApiError;
  traceId?: string;
  timestamp: string;
}

export interface TokenPair {
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
}

export interface SafeUser {
  id: string;
  email: string;
  name: string;
  role: string;
  createdAt: string;
  updatedAt: string;
}

export interface Conversation {
  id: string;
  title: string | null;
  userId: string;
  agentId: string | null;
  /** Set when the user archived it; null or absent while active. */
  archivedAt?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ConversationMessage {
  id: string;
  role: "user" | "assistant" | "system" | "tool";
  content: string;
  metadata?: Record<string, unknown>;
  createdAt: string;
}

export interface ConversationWithMessages extends Conversation {
  messages: ConversationMessage[];
}

// ---------------------------------------------------------------------------
// UI V2 — session transport.
//
// The refresh token is NEVER visible to this file. It lives in an HttpOnly
// cookie set by the API, so script on this page — ours or an attacker's —
// cannot read it. What is held here is the short-lived (15 min) access token,
// in a module variable ONLY: not localStorage, not sessionStorage, not a
// readable cookie. Nothing that survives a reload on its own.
//
// Persistence therefore comes from the cookie, not from web storage. On a cold
// load the app has no access token and asks /auth/refresh for one; the browser
// attaches the cookie, and a valid session is restored without the user ever
// re-entering a password. That is what makes login survive a closed tab, and
// it is also why "log in again on every visit" was happening before: tokens
// were in sessionStorage, which is cleared the moment the tab closes.
// ---------------------------------------------------------------------------

let _accessToken: string | null = null;

/** Non-secret UI preference. Safe in localStorage; it is not a credential. */
const REMEMBER_KEY = "jarvis_remember";

/** Keys written by the pre-V2 build. Removed on sight, never read. */
const LEGACY_TOKEN_KEYS = ["jarvis_access", "jarvis_refresh"];

export function setAccessToken(token: string | null): void {
  _accessToken = token;
  // A new token is a new session: the next expiry deserves its own notice.
  if (token) _sessionExpiredNotified = false;
}

export function getAccessToken(): string | null {
  return _accessToken;
}

export function setRemember(remember: boolean): void {
  if (typeof window === "undefined") return;
  try {
    localStorage.setItem(REMEMBER_KEY, remember ? "1" : "0");
  } catch {
    // Blocked site data. The session still works; it just will not outlive
    // the browser, which is the safe direction to fail in.
  }
}

export function getRemember(): boolean {
  if (typeof window === "undefined") return false;
  try {
    return localStorage.getItem(REMEMBER_KEY) === "1";
  } catch {
    return false;
  }
}

/**
 * Deletes anything a previous version of this app left in web storage.
 *
 * An upgrading browser can still be holding a real refresh token in
 * sessionStorage from the old build. Clearing it is part of the fix, not
 * housekeeping — leaving it behind would preserve exactly the exposure the
 * cookie was introduced to remove.
 */
export function purgeLegacyTokenStorage(): void {
  if (typeof window === "undefined") return;
  for (const key of LEGACY_TOKEN_KEYS) {
    try {
      sessionStorage.removeItem(key);
      localStorage.removeItem(key);
    } catch {
      // Unreadable storage cannot be holding anything we could have written.
    }
  }
}

if (typeof window !== "undefined") {
  purgeLegacyTokenStorage();
}

/** Drops the in-memory session. Does NOT revoke server-side; logout() does. */
export function clearTokens(): void {
  _accessToken = null;
  if (typeof window !== "undefined") {
    try {
      localStorage.removeItem(REMEMBER_KEY);
    } catch {
      // Nothing readable to clear.
    }
  }
  purgeLegacyTokenStorage();
}

// ---------------------------------------------------------------------------
// P0 — the session-expiry notice.
//
// A refresh that the server REFUSES is the one moment this client knows the
// session is gone. Until now the knowledge stopped here: the failing request
// got an error envelope, every other screen kept its stale idea of the user,
// and the next action failed the same way. The owner of the session state
// (the auth provider) is told once, so it can move the person to the existing
// login experience with a sentence that explains why.
//
// ONCE is the point. Ten protected requests can 401 together; ten redirects or
// ten notices would be a loop, not a fix. A new access token clears the latch.
// A transport failure while refreshing NOTIFIES NOBODY: the session may be
// perfectly valid and the network merely absent. That distinction is why
// `refreshTokens` reports why it failed rather than only that it did.
// ---------------------------------------------------------------------------

type SessionExpiredListener = () => void;

let _sessionExpiredListener: SessionExpiredListener | null = null;
let _sessionExpiredNotified = false;

/**
 * Register the one owner of session state. Passing null unregisters it; the
 * auth provider does that on unmount so a listener cannot outlive its tree.
 */
export function setSessionExpiredListener(listener: SessionExpiredListener | null): void {
  _sessionExpiredListener = listener;
  if (listener) _sessionExpiredNotified = false;
}

/** Clear the latch so a later expiry is reported again (after a dismissal). */
export function acknowledgeSessionExpired(): void {
  _sessionExpiredNotified = false;
}

function notifySessionExpired(): void {
  if (_sessionExpiredNotified) return;
  _sessionExpiredNotified = true;
  try {
    _sessionExpiredListener?.();
  } catch {
    // The listener belongs to the UI; its failure cannot fail a request.
  }
}

/**
 * The response as an API envelope, or null when it is not one.
 *
 * `res.json()` can succeed on anything — a proxy's HTML error page is a
 * `SyntaxError`, but a JSON array or a bare `true` parse fine and then read
 * like a successful envelope with no data. Both are classified, never
 * swallowed into `NETWORK_ERROR`.
 */
function asApiResponse<T>(value: unknown): ApiResponse<T> | null {
  if (typeof value !== "object" || value === null) return null;
  const candidate = value as { success?: unknown; error?: unknown };
  if (typeof candidate.success !== "boolean") return null;
  if (candidate.success) return value as ApiResponse<T>;

  const error = candidate.error as { code?: unknown; message?: unknown } | undefined;
  if (typeof error?.code === "string" && typeof error?.message === "string") {
    return value as ApiResponse<T>;
  }

  // The Workspace routes answer 403/409/503 with their own task envelope
  // (`status` and `message`, no `error`). Rejecting it here hid the state the
  // panels render their "Connect Google" button from.
  const task = value as { status?: unknown; message?: unknown };
  if (typeof task.status !== "string" || typeof task.message !== "string") return null;
  return {
    success: false,
    error: { code: task.status.toUpperCase(), message: task.message },
    data: value as T,
    timestamp: new Date().toISOString(),
  };
}

/**
 * The classified failure for a response whose body was not a usable envelope.
 *
 * A 5xx is the server failing to answer; anything else is a response this
 * client cannot read. 401 is kept as an authentication failure so a caller
 * still sees the same code it saw before for an unreadable unauthorized reply.
 */
function classifiedFailure(status: number): ApiResponse<never> {
  const timestamp = new Date().toISOString();
  if (status === 401) {
    return {
      success: false,
      error: { code: "AUTHENTICATION_REQUIRED", message: "Authentication required" },
      timestamp,
    };
  }
  if (status >= 500) {
    return {
      success: false,
      error: {
        code: "SERVER_ERROR",
        message: "The server could not complete the request. Please try again.",
      },
      timestamp,
    };
  }
  return {
    success: false,
    error: {
      code: "INVALID_RESPONSE",
      message: "The server returned a response this app could not read.",
    },
    timestamp,
  };
}

async function readBody<T>(res: { json: () => Promise<unknown> }): Promise<ApiResponse<T> | null> {
  try {
    return asApiResponse<T>(await res.json());
  } catch {
    // Not JSON at all.
    return null;
  }
}

async function request<T>(
  path: string,
  options: RequestInit = {}
): Promise<ApiResponse<T>> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    // Tells the API to speak cookies to this client: the refresh token is set
    // as HttpOnly and withheld from the response body.
    "X-Auth-Mode": "cookie",
    ...((options.headers as Record<string, string>) || {}),
  };

  if (_accessToken) {
    headers["Authorization"] = `Bearer ${_accessToken}`;
  }

  try {
    const res = await fetch(`${API_BASE}${path}`, {
      ...options,
      headers,
      // Required for the refresh cookie to be sent at all: fetch omits
      // credentials on cross-origin requests by default, and the web app and
      // the API are different origins (different ports).
      credentials: "include",
    });

    const body = await readBody<T>(res);

    // A 401 here means the ACCESS token expired, which is routine every 15
    // minutes. The refresh cookie may still be perfectly valid, so this is
    // attempted without any local evidence of a refresh token — there is none
    // to have. `/auth/refresh` is excluded to avoid recursing on itself.
    if (res.status === 401 && !path.startsWith("/auth/refresh")) {
      const refreshed = await refreshTokens();
      if (refreshed) {
        headers["Authorization"] = `Bearer ${_accessToken}`;
        const retryRes = await fetch(`${API_BASE}${path}`, {
          ...options,
          headers,
          credentials: "include",
        });
        const retryBody = await readBody<T>(retryRes);
        // A second 401 is returned as it arrived; it is never refreshed again
        // and never recursed into.
        return retryBody ?? classifiedFailure(retryRes.status);
      }
      // The session is genuinely gone (that was decided in `refreshTokens`,
      // which also told the auth provider and dropped the stale token). Fall
      // through to the original answer.
    }

    // A body this client cannot read is classified by the status it came with,
    // not flattened into a transport failure it never was.
    return body ?? classifiedFailure(res.status);
  } catch (err) {
    // An abort is a decision this app made — a voice turn the user replaced,
    // a panel that unmounted, a turn the person stopped — not a failure of the
    // network. Reporting it as one puts "Network request failed" in front of a
    // user who did nothing wrong, and hides the fact that the request was
    // deliberately dropped. `sendChatMessage` turns its own deadline into
    // CHAT_TIMEOUT; a caller's signal stays ABORTED.
    if ((err as { name?: string })?.name === "AbortError") {
      return {
        success: false,
        error: { code: "ABORTED", message: "Request was cancelled" },
        timestamp: new Date().toISOString(),
      };
    }
    return {
      success: false,
      error: { code: "NETWORK_ERROR", message: "Network request failed" },
      timestamp: new Date().toISOString(),
    };
  }
}

/**
 * Trades the refresh cookie for a fresh access token.
 *
 * Sends no token: the browser attaches the HttpOnly cookie, which this code
 * cannot read. `rememberMe` is restated because the server cannot see whether
 * the browser is holding a session or a persistent cookie, and defaulting to
 * "session" must not silently extend a deliberately-temporary login.
 *
 * In-flight requests are shared. A cold page load fires several protected
 * fetches at once, all of which 401 together; without this they would each
 * rotate the refresh token, and the rotations would invalidate one another.
 */
let _refreshInFlight: Promise<boolean> | null = null;

async function refreshTokens(): Promise<boolean> {
  if (_refreshInFlight) return _refreshInFlight;

  _refreshInFlight = (async () => {
    // Whether there was a session to lose. A cold page load has no in-memory
    // token: a refused refresh there means "you were not signed in", not "your
    // session expired", and must not show an expiry notice.
    const hadSession = _accessToken !== null;
    let refused = false;

    try {
      const res = await fetch(`${API_BASE}/auth/refresh`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Auth-Mode": "cookie" },
        credentials: "include",
        body: JSON.stringify({ rememberMe: getRemember() }),
      });
      const status = (res as { status?: number }).status;
      const envelope = asApiResponse<Omit<TokenPair, "refreshToken">>(await res.json());
      if (envelope?.success && envelope.data?.accessToken) {
        setAccessToken(envelope.data.accessToken);
        return true;
      }
      // A 401/403 is the server refusing the cookie. A missing mock status (or
      // a 200 carrying a failure envelope) is treated the same way, because a
      // server that answers at all has judged the session. A 5xx during the
      // refresh says the server broke, not that the session ended.
      refused =
        status === 401 ||
        status === 403 ||
        (status === undefined && envelope !== null);
    } catch {
      // Network failure is indistinguishable here from an expired session in
      // the old code; it is NOT here. A transport failure says nothing about
      // whether the cookie is still valid, so nothing is cleared and nobody is
      // told the session ended.
    }

    if (hadSession && refused) {
      clearTokens();
      notifySessionExpired();
    }
    return false;
  })();

  try {
    return await _refreshInFlight;
  } finally {
    _refreshInFlight = null;
  }
}

/**
 * Restores a session on app start, if the browser still holds a valid cookie.
 *
 * This is the whole persistence mechanism: no stored credential is read, the
 * cookie is simply presented and either honoured or not.
 */
export async function bootstrapSession(): Promise<boolean> {
  return refreshTokens();
}

/**
 * VO-2.1 — a fresh access token for a long-lived connection (a socket).
 *
 * The SAME single-flight refresh the HTTP path uses, deliberately: a socket
 * whose session ended and a burst of 401s arriving together must rotate the
 * refresh cookie once between them, or the rotations invalidate one another.
 * True when a new access token is now held.
 */
export async function refreshAccessToken(): Promise<boolean> {
  return refreshTokens();
}

// The response no longer carries `refreshToken` for this client — the API
// withholds it and sets the cookie instead — so the token shape is narrowed
// rather than lying about what arrives.
export type BrowserTokenPair = Omit<TokenPair, "refreshToken">;

export async function register(
  email: string,
  name: string,
  password: string,
  rememberMe = true
): Promise<ApiResponse<{ user: SafeUser; tokens: BrowserTokenPair }>> {
  return request("/auth/register", {
    method: "POST",
    body: JSON.stringify({ email, name, password, rememberMe }),
  });
}

export async function login(
  email: string,
  password: string,
  rememberMe = true
): Promise<ApiResponse<{ user: SafeUser; tokens: BrowserTokenPair }>> {
  return request("/auth/login", {
    method: "POST",
    body: JSON.stringify({ email, password, rememberMe }),
  });
}

export async function getMe(): Promise<ApiResponse<SafeUser>> {
  return request("/auth/me");
}

// ---------------------------------------------------------------------------
// P0 — the browser's own bound on a chat turn.
//
// It sits ABOVE the server's (120s, `DEFAULT_CHAT_TURN_TIMEOUT_MS` in
// `@jarvis/core`) on purpose: the server's typed `CHAT_TIMEOUT` should arrive
// first, so the user reads "took too long" rather than a client abort that
// looks like a cancellation. This is the last resort for a server or proxy
// that never answers at all.
//
// The duration and the sentence are duplicated here rather than imported from
// the core barrel: the web build may not import that barrel (it reaches
// `node:crypto`), and a new subpath export would be a package change for one
// constant. If either changes, change both.
// ---------------------------------------------------------------------------
export const DEFAULT_CHAT_REQUEST_TIMEOUT_MS = 150_000;
const CHAT_TIMEOUT_MESSAGE =
  "JARVIS took too long to respond. The request was stopped — you can try again.";

/** What one answered chat turn carries. */
export interface ChatTurnPayload {
  message: string;
  conversationId: string;
  agentId?: string;
  metadata?: Record<string, unknown>;
  pendingAction?: Record<string, unknown>;
}

export async function sendChatMessage(
  message: string,
  conversationId?: string,
  agentId?: string,
  activeSurfaceKeys?: string[],
  signal?: AbortSignal,
  /**
   * Phase 14 — the project a NEW conversation belongs to. The server reads it
   * only when it creates the conversation, and only after checking it is one
   * of this user's own; a conversation's project never changes afterwards.
   */
  projectId?: string,
  /**
   * Phase 18.2 — "voice" for a spoken turn. It only narrows what the server
   * will run (speech cannot start a workflow library sync); the server also
   * recognises its own recent transcripts, so leaving it out widens nothing.
   */
  inputMode?: "voice",
  /**
   * P0 — this request's own bound. Defaults to
   * `DEFAULT_CHAT_REQUEST_TIMEOUT_MS`; a caller may shorten it for a bound it
   * owns (tests do), but the value is floored at zero so a negative cannot
   * abort before the request starts.
   */
  timeoutMs: number = DEFAULT_CHAT_REQUEST_TIMEOUT_MS
): Promise<ApiResponse<ChatTurnPayload>> {
  // The deadline and the caller's signal are COMBINED, never replaced: either
  // one must stop the request, and the two outcomes are kept apart below.
  // A turn the caller already cancelled never starts: no request, no refresh.
  if (signal?.aborted) {
    return {
      success: false,
      error: { code: "ABORTED", message: "Request was cancelled" },
      timestamp: new Date().toISOString(),
    };
  }

  const turnAbort = new AbortController();
  const propagateAbort = () => turnAbort.abort(signal?.reason);
  if (signal) {
    if (signal.aborted) turnAbort.abort(signal.reason);
    else signal.addEventListener("abort", propagateAbort, { once: true });
  }

  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    turnAbort.abort();
  }, Math.max(0, timeoutMs));

  try {
    const res = await request<ChatTurnPayload>("/chat", {
      method: "POST",
      signal: turnAbort.signal,
      body: JSON.stringify({
        message,
        conversationId,
        agentId,
        ...(projectId && !conversationId ? { projectId } : {}),
        // Which contextual surfaces are on screen RIGHT NOW.
        //
        // Only the browser knows: a surface may have closed itself on an idle
        // timer since the last turn. The server uses it to decide whether to
        // update the panel already open or open a new one — without it, "Bitcoin
        // ka bhi" stacks a second market card beside the first.
        ...(activeSurfaceKeys && activeSurfaceKeys.length > 0
          ? { metadata: { activeSurfaceKeys } }
          : {}),
        ...(inputMode ? { inputMode } : {}),
      }),
    });

    // The abort came from the deadline, not from the person: that is a
    // timeout, and it carries its own code so the store can offer a retry.
    if (timedOut && res.error?.code === "ABORTED") {
      return {
        success: false,
        error: { code: "CHAT_TIMEOUT", message: CHAT_TIMEOUT_MESSAGE },
        timestamp: new Date().toISOString(),
      };
    }
    return res;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", propagateAbort);
  }
}

// ---------------------------------------------------------------------------
// S5 — the one explicit feedback signal.
//
// Sent against the request's `traceId`, which the API already returns on the
// chat envelope and already persists on the assistant message, so nothing new
// has to be correlated. HELPFUL and NOT_HELPFUL are the only values; a turn
// that was never rated simply has no row, which is a different thing from
// NOT_HELPFUL and stays different.
// ---------------------------------------------------------------------------
export type UserFeedbackValue = "HELPFUL" | "NOT_HELPFUL";

export async function sendMessageFeedback(
  traceId: string,
  feedback: UserFeedbackValue
): Promise<ApiResponse<{ traceId: string; feedback: UserFeedbackValue | null }>> {
  return request(`/activity/trace/${encodeURIComponent(traceId)}/feedback`, {
    method: "POST",
    body: JSON.stringify({ feedback }),
  });
}

// ---------------------------------------------------------------------------
// S6 — objective evaluation.
//
// A read-only view of ONE request: what the user asked for, split into
// objectives by the server's fixed rules, and what the server-written evidence
// proves about each. The frontend PRESENTS this; it never recomputes it. There
// is no score, confidence or overall verdict in the contract and none may be
// derived here.
//
// These mirror the S6 contract in `@jarvis/core` (objective-evaluation.ts and
// objective-extraction.ts) field for field. They are declared locally because
// the web app may not import the `@jarvis/core` root — it pulls `node:crypto`
// into the webpack build. Two contract `Date` fields arrive as ISO strings over
// JSON, so they are typed as strings. `code` is typed as a string because its
// server-side enum is owned by the integration contract, which this file does
// not mirror.
//
// Keyed by `traceId` — the value the chat envelope returns and the assistant
// message stores. The browser-only `requestId` in message metadata is NOT a
// trace id and must never be sent here.
// ---------------------------------------------------------------------------
export type ObjectiveStatus =
  | "EVIDENCED"
  | "AWAITING_APPROVAL"
  | "BLOCKED"
  | "NOT_ATTEMPTED"
  | "NOT_EVALUABLE";

export type EvidenceClass = "RETRIEVE" | "EXTERNAL_WRITE" | "COMPOSE" | "ANALYZE";

export type MissingEvidence =
  | "REQUEST_TEXT"
  | "OBJECTIVE_CLASS"
  | "ROW_LIMIT"
  | "TURN_CONCLUSION"
  | "RESPONSE_MEANING"
  | "ATTRIBUTION"
  | "CORROBORATION"
  | "DEFERRED_TO_TASK"
  | "UNRECORDED_WRITE_PATH";

export type AssessmentRule =
  | "RETRIEVE_READ_PROVEN"
  | "RETRIEVE_READ_UNCORROBORATED"
  | "RETRIEVE_ATTEMPTS_STOPPED"
  | "WRITE_EXECUTION_PROVEN"
  | "WRITE_AWAITING_APPROVAL"
  | "WRITE_UNCORROBORATED"
  | "WRITE_ATTEMPTS_STOPPED"
  | "WRITE_NOT_ATTEMPTED"
  | "WRITE_PATH_UNRECORDED"
  | "RESPONSE_ONLY"
  | "RESPONSE_STOPPED"
  | "TURN_FAILED_UNATTEMPTED"
  | "DEFERRED_TO_TASK"
  | "ATTRIBUTION_AMBIGUOUS"
  | "TURN_CONCLUSION_UNKNOWN"
  | "ROW_LIMIT_ABSENCE_UNPROVEN";

export type Refusal =
  | "POLICY"
  | "NOT_REQUESTED"
  | "CLARIFICATION_REQUIRED"
  | "APPROVAL_GATE_MISSING"
  | "PERMISSION"
  | "UNSPECIFIED_REJECTION";

export type EvidenceFactKind =
  | "TOOL_RESULT"
  | "TOOL_REFUSED"
  | "APPROVAL_REQUESTED"
  | "WRITE_PLANNED"
  | "WRITE_EXECUTED"
  | "PROVIDER_RESULT"
  | "TURN_VERDICT"
  | "REPLY_STORED"
  | "TASK_CREATED";

/** One thing the user asked for, in their own words. */
export interface Objective {
  objectiveId: string;
  /** A verbatim substring of the request. Rendered as-is, never rewritten. */
  text: string;
  evidenceClass: EvidenceClass;
  skills: string[];
}

export interface ObjectiveAssessment {
  objectiveId: string;
  status: ObjectiveStatus;
  rule: AssessmentRule;
  evidence: string[];
  /** Present if and only if the status is NOT_EVALUABLE. */
  missing?: MissingEvidence;
}

export interface EvidenceFact {
  ref: string;
  kind: EvidenceFactKind;
  at: string;
  toolId?: string;
  action?: string;
  result?: ActivityResult;
  refusal?: Refusal;
  code?: string;
  approvalId?: string;
  verification?: GoogleWriteVerification;
  taskId?: string;
}

export interface ObjectiveEvaluation {
  traceId: string;
  bound: boolean;
  objectives: Objective[];
  /** One per objective, in the same order. */
  assessments: ObjectiveAssessment[];
  facts: EvidenceFact[];
  /** Trace-level unknowns. */
  missing: MissingEvidence[];
  feedback: UserFeedbackValue | null;
  /** The latest row read, not the clock. Null when nothing was read. */
  asOf: string | null;
}

export async function getObjectiveEvaluation(
  traceId: string
): Promise<ApiResponse<ObjectiveEvaluation>> {
  return request(`/activity/trace/${encodeURIComponent(traceId)}/evaluation`);
}

export async function listConversations(
  options: { archived?: boolean } = {}
): Promise<ApiResponse<Conversation[]>> {
  return request(options.archived ? "/conversations?archived=true" : "/conversations");
}

/** Renames a conversation, or archives / restores it. Owner only. */
export async function updateConversation(
  id: string,
  changes: { title?: string; archived?: boolean }
): Promise<ApiResponse<Conversation>> {
  return request(`/conversations/${encodeURIComponent(id)}`, {
    method: "PATCH",
    body: JSON.stringify(changes),
  });
}

export async function deleteConversation(id: string): Promise<ApiResponse<{ id: string }>> {
  return request(`/conversations/${encodeURIComponent(id)}`, { method: "DELETE" });
}

export async function getConversation(
  id: string
): Promise<ApiResponse<ConversationWithMessages>> {
  return request(`/conversations/${id}`);
}

/**
 * Ends the session on the SERVER, then locally.
 *
 * The previous implementation only dropped the in-memory copy, which left the
 * refresh token valid in the database for its full 7 days — "logging out" did
 * not actually end the session. This revokes it and clears the cookie.
 *
 * Local state is cleared even when the call fails: a user who asked to be
 * logged out must never be left looking logged in.
 */
export async function logout(): Promise<void> {
  try {
    await fetch(`${API_BASE}/auth/logout`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Auth-Mode": "cookie" },
      credentials: "include",
      body: "{}",
    });
  } catch {
    // Offline logout is still a logout on this device.
  } finally {
    clearTokens();
  }
}

// ---------------------------------------------------------------------------
// PHASE 10.7 — Approvals
// ---------------------------------------------------------------------------

export interface ApprovalSummaryInfo {
  actionSummary: string;
  accountRedacted?: string;
  budget?: string;
  targetResource?: string;
  detailLines: Array<{ label: string; value: string }>;
}

export type ApprovalStatusValue =
  | "pending"
  | "approved"
  | "consumed"
  | "rejected"
  | "expired";

export interface ApprovalRecord extends ApprovalSummaryInfo {
  approvalId: string;
  toolId: string;
  /**
   * The tool's declared risk, read from the same registry that gates execution.
   * Optional: an unknown tool reports nothing rather than a guessed default.
   */
  risk?: "READ_ONLY" | "LOW_IMPACT" | "EXTERNAL_SIDE_EFFECT" | "HIGH_IMPACT" | "FINANCIAL";
  paramsHash?: string;
  status: ApprovalStatusValue;
  createdAt: string;
  expiresAt: string;
  resolvedAt?: string;
  // Phase 19.1 (C1) — raw approval parameters are never returned to the client.
  // A Google write carries a reviewed `plan` instead.
  plan?: Record<string, unknown>;
  executionId?: string;
  executionStatus?: string;
  /**
   * Phase 17 — a change to an Organization's shared connection (a Meta write):
   * approved by another owner or admin of that Organization, never by the
   * person who asked for it. The server enforces it; these say what to show.
   */
  needsIndependentApproval?: boolean;
  /** Whether THIS reader may approve it now, as the server decided. */
  canApprove?: boolean;
  /** Approved by an owner or admin other than its requester. */
  decidedByAnother?: boolean;
  /** Who asked for it — sent only to the approvers it waits for. */
  requestedBy?: string;
}

export interface Paginated<T> {
  success: boolean;
  data?: T[];
  pagination?: { page: number; limit: number; total: number; totalPages: number };
  error?: ApiError;
  timestamp: string;
}

/**
 * `scope: "review"` lists other members' changes waiting for this account's
 * decision, in Organizations where it is an owner or admin (Phase 17). The
 * server decides who is an approver; `status` does not apply to that list.
 */
export async function listApprovals(
  status?: ApprovalStatusValue,
  page = 1,
  limit = 20,
  scope?: "review"
): Promise<Paginated<ApprovalRecord>> {
  const qs = new URLSearchParams({ page: String(page), limit: String(limit) });
  if (status) qs.set("status", status);
  if (scope) qs.set("scope", scope);
  return request(`/approvals?${qs.toString()}`);
}

export async function getApproval(
  id: string
): Promise<ApiResponse<ApprovalRecord>> {
  return request(`/approvals/${id}`);
}

export async function approveApproval(
  id: string
): Promise<ApiResponse<{ approvalId: string; status: string }>> {
  return request(`/approvals/${id}/approve`, { method: "POST" });
}

export async function rejectApproval(
  id: string
): Promise<ApiResponse<{ approvalId: string; status: string }>> {
  return request(`/approvals/${id}/reject`, { method: "POST" });
}

// ---------------------------------------------------------------------------
// PHASE 11.9C — Pending Action API
// ---------------------------------------------------------------------------

export async function getPendingAction(
  conversationId: string
): Promise<ApiResponse<Record<string, unknown> | null>> {
  const qs = new URLSearchParams({ conversationId });
  return request(`/pending-actions?${qs.toString()}`);
}

export async function confirmPendingAction(
  id: string,
  conversationId: string
): Promise<
  ApiResponse<{
    pendingAction: Record<string, unknown>;
    executionResult?: Record<string, unknown>;
    // UEE-4.2A.1 — what the SERVER says happened, derived from the executor's result. Read these
    // through `readExecutionVerdict`, which refuses anything it does not recognise.
    executionState?: string;
    executionVerified?: boolean;
    executionReport?: Record<string, unknown>;
  }>
> {
  return request(`/pending-actions/${id}/confirm`, {
    method: "POST",
    body: JSON.stringify({ conversationId }),
  });
}

export async function rejectPendingActionApi(
  id: string,
  conversationId: string
): Promise<ApiResponse<{ message: string }>> {
  return request(`/pending-actions/${id}/reject`, {
    method: "POST",
    body: JSON.stringify({ conversationId }),
  });
}

export async function modifyPendingAction(
  id: string,
  conversationId: string,
  params: Record<string, unknown>
): Promise<ApiResponse<{ pendingAction: Record<string, unknown>; message: string }>> {
  return request(`/pending-actions/${id}/modify`, {
    method: "POST",
    body: JSON.stringify({ conversationId, params }),
  });
}

// ---------------------------------------------------------------------------
// PHASE 11.9B — Opportunity Queue
// ---------------------------------------------------------------------------

export type OpportunityPriority = "CRITICAL" | "HIGH" | "MEDIUM" | "LOW" | "IGNORE";
export type OpportunityDisplayStatus =
  | "NEW"
  | "REVIEWED"
  | "APPROVAL_PENDING"
  | "APPROVED"
  | "REJECTED"
  | "EXPIRED"
  | "EXECUTED"
  | "FAILED";

export interface OpportunityRationale {
  positiveFactors: string[];
  negativeFactors: string[];
  riskNote: string;
  historicalNote: string | null;
  limitations: string[];
}

/** One item in the ranked opportunity queue — list view. */
export interface OpportunityQueueItem {
  recommendationId: string;
  accountId: string;
  entityId: string;
  entityType: string;
  actionType: string;
  objective?: string | null;
  score: number;
  priority: OpportunityPriority;
  severity: string;
  confidence: "HIGH" | "MEDIUM" | "LOW";
  expectedImpact: string;
  risk: "LOW" | "MEDIUM" | "HIGH";
  urgency: string;
  reversibility: string;
  historicalEvidenceStrength: string;
  explanation: string;
  rationale: OpportunityRationale;
  diagnosisId: string;
  anomalyCount: number;
  historicalSampleSize: number;
  displayStatus: OpportunityDisplayStatus;
  status: string;
  approvalId?: string;
  conflicted: boolean;
  conflictWith: string[];
  createdAt: string;
  expiresAt: string;
  scoringVersion: number;
  calculatedAt: string;
}

/** Full detail for the human review panel. */
export interface OpportunityQueueItemDetail extends Omit<OpportunityQueueItem, "rationale"> {
  diagnosisCategory?: string | null;
  reason: string;
  currentMetrics: Record<string, unknown>;
  metricDetails: Array<{
    metric: string;
    currentValue: number | null;
    baselineValue: number | null;
    changePercent: number | null;
    direction: string;
  }>;
  anomalies: Array<{
    metric: string;
    severity: string;
    direction: string;
    percentDeviation: number | null;
    detectedAt: string;
  }>;
  currency?: string;
  currentState: Record<string, unknown>;
  proposedState: Record<string, unknown>;
  historicalConsistency?: string;
  contradictoryEvidenceCount: number;
  sampleQuality?: string;
  historicalLimitations: string[];
  positiveFactors: string[];
  negativeFactors: string[];
  riskNote: string;
  historicalNote: string | null;
  limitations: string[];
  preconditions: string[];
  requiresApproval: true;
  approvalRequirements: {
    requiresHumanApproval: true;
    boundToUser: boolean;
    boundToTool: string;
    paramsHashProtected: boolean;
    expiresAt: string;
    staleStateProtected: boolean;
  };
}

export interface NoOpportunityExplanation {
  reason: string;
  message: string;
}

export interface OpportunityQueueResponse {
  success: boolean;
  items?: OpportunityQueueItem[];
  nextCursor?: string | null;
  totalEligible?: number;
  ineligibleCount?: number;
  noOpportunity?: NoOpportunityExplanation;
  error?: ApiError;
  timestamp: string;
}

export interface OpportunityDetailResponse {
  success: boolean;
  opportunity?: OpportunityQueueItemDetail;
  staleWarning?: {
    isStale: boolean;
    reasons: string[];
    message: string;
  } | null;
  approvalHandoff?: {
    approvalId: string | null;
    approvalRoute: string;
    message: string;
  };
  error?: ApiError;
  timestamp: string;
}

export async function listOpportunities(options?: {
  priority?: OpportunityPriority;
  status?: OpportunityDisplayStatus;
  entityType?: string;
  actionType?: string;
  limit?: number;
  cursor?: string;
}): Promise<OpportunityQueueResponse> {
  const qs = new URLSearchParams();
  if (options?.priority) qs.set("priority", options.priority);
  if (options?.status) qs.set("status", options.status);
  if (options?.entityType) qs.set("entityType", options.entityType);
  if (options?.actionType) qs.set("actionType", options.actionType);
  if (options?.limit) qs.set("limit", String(options.limit));
  if (options?.cursor) qs.set("cursor", options.cursor);
  const suffix = qs.toString() ? `?${qs.toString()}` : "";
  return request(`/opportunities${suffix}`);
}

export async function getOpportunity(
  id: string
): Promise<OpportunityDetailResponse> {
  return request(`/opportunities/${id}`);
}

// ---------------------------------------------------------------------------
// PHASE 11.10 — On-demand account analysis
//
// POST /api/v1/analysis runs the SAME shared AnalysisGenerator the JARVIS
// `meta.analyze` tool uses. `dryRun` is the only accepted field; the account is
// the server-configured one and NO accountId from this file could ever be
// honoured — which is why this helper takes no account id.
// ---------------------------------------------------------------------------

export type AnalysisStatus =
  | "COMPLETED"
  | "DRY_RUN_OK"
  | "NO_ANALYSIS";

export interface AnalysisTarget {
  id: string;
  entityLevel: string;
  name?: string;
  criticalCount?: number;
  warningCount?: number;
  maxDeviation?: number;
}

export interface AnalysisScanSummary {
  level: string;
  inventory: Record<string, number>;
  insightRowCount: number;
  candidateCount: number;
  scannedCount: number;
  eligibleCount: number;
  criticalCount: number;
  anomalyCount: number;
  topTarget?: AnalysisTarget;
}

export interface AnalysisOutcomeView {
  status: AnalysisStatus;
  accountId?: string;
  traceId?: string;
  reason?: string;
  message?: string;
  detail?: string;
  target?: AnalysisTarget;
  scanSummary?: AnalysisScanSummary;
  recommendationId?: string;
}

export type AnalysisResponse = ApiResponse<{ analysis: AnalysisOutcomeView }>;

export async function analyzeAccount(
  dryRun = false
): Promise<AnalysisResponse> {
  return request("/analysis", {
    method: "POST",
    body: JSON.stringify({ dryRun }),
  });
}

// ---------------------------------------------------------------------------
// Sprint 4.3 — Dashboard API
//
// Thin wrappers over /api/v1/dashboard. Every figure originates in an existing
// service; nothing here computes a metric.
// ---------------------------------------------------------------------------

export interface DashboardSummary {
  pendingApprovals: number;
  conversations: number;
  knowledgeDocuments: number;
  knowledgeProcessed: number;
  openOpportunities: number;
  metaConfigured: boolean;
}

export interface DashboardStatus {
  service: string;
  uptimeSeconds: number;
  capabilities: {
    knowledgeBase: boolean;
    retrieval: boolean;
    memory: boolean;
    embeddings: boolean;
    metaAds: boolean;
  };
}

/**
 * A metric is `null` when Meta reported nothing for it. Null is not zero: a
 * zero is a measurement, a null is a gap, and the charts render them
 * differently.
 */
export interface MetricTotals {
  spend: number | null;
  impressions: number | null;
  clicks: number | null;
  reach: number | null;
  conversions: number | null;
  revenue: number | null;
  ctr: number | null;
  cpc: number | null;
  cpm: number | null;
  cpa: number | null;
  roas: number | null;
}

export interface MetricPoint extends MetricTotals {
  date: string;
}

export interface CampaignMetrics extends MetricTotals {
  campaignId: string | null;
  campaignName: string | null;
  date: string | null;
}

export interface DateRangeParams {
  startDate?: string;
  endDate?: string;
}

function rangeQuery(range?: DateRangeParams): string {
  if (!range?.startDate || !range?.endDate) return "";
  const qs = new URLSearchParams({ startDate: range.startDate, endDate: range.endDate });
  return `?${qs.toString()}`;
}

export async function getDashboardSummary(): Promise<ApiResponse<DashboardSummary>> {
  return request("/dashboard/summary");
}

export async function getDashboardStatus(): Promise<ApiResponse<DashboardStatus>> {
  return request("/dashboard/status");
}

export async function getMetaOverview(
  range?: DateRangeParams
): Promise<ApiResponse<{ accountId: string; dateRange: { start: string; end: string }; totals: MetricTotals; rowCount: number }>> {
  return request(`/dashboard/meta/overview${rangeQuery(range)}`);
}

export async function getMetaTimeseries(
  range?: DateRangeParams
): Promise<ApiResponse<{ accountId: string; dateRange: { start: string; end: string }; series: MetricPoint[]; pointCount: number }>> {
  return request(`/dashboard/meta/timeseries${rangeQuery(range)}`);
}

export async function getMetaCampaigns(
  range?: DateRangeParams,
  limit?: number
): Promise<ApiResponse<{ accountId: string; dateRange: { start: string; end: string }; campaigns: CampaignMetrics[]; campaignCount: number }>> {
  const qs = new URLSearchParams();
  if (range?.startDate && range?.endDate) {
    qs.set("startDate", range.startDate);
    qs.set("endDate", range.endDate);
  }
  if (limit) qs.set("limit", String(limit));
  const suffix = qs.toString() ? `?${qs.toString()}` : "";
  return request(`/dashboard/meta/campaigns${suffix}`);
}

// ---------------------------------------------------------------------------
// Sprint 4.5 — Knowledge Base
//
// Thin wrappers over the Sprint 3.6 endpoints. Extraction, chunking, embedding
// and retrieval all happen server-side; nothing here reimplements any of it.
// ---------------------------------------------------------------------------

/** Mirrors SUPPORTED_DOCUMENT_EXTENSIONS so the picker and the pre-flight agree. */
export const KNOWLEDGE_EXTENSIONS = [".pdf", ".docx", ".txt", ".md"] as const;

/** The API's decoded-byte ceiling (MAX_UPLOAD_BYTES). Checked before encoding. */
export const KNOWLEDGE_MAX_BYTES = 6 * 1024 * 1024;

export interface KnowledgeDocument {
  id: string;
  title: string;
  documentType: string;
  mimeType?: string | null;
  source?: string | null;
  status: string;
  createdAt: string;
  updatedAt: string;
  fileName?: string | null;
  charCount?: number;
  wordCount?: number;
  byteSize?: number;
  pageCount?: number;
  /** Present only on the single-document read. */
  content?: string;
}

export interface KnowledgeSection {
  title?: string;
  level?: number;
  order?: number;
}

export interface KnowledgeChunk {
  id: string;
  chunkIndex: number;
  content: string;
  pageNumbers: number[];
  sections?: KnowledgeSection[];
  primarySection?: KnowledgeSection | null;
  charCount?: number;
  wordCount?: number;
}

export interface KnowledgeSearchHit {
  chunkId: string;
  documentId: string;
  documentTitle: string;
  documentType: string;
  source?: string | null;
  chunkIndex: number;
  content: string;
  score: number;
  pageNumbers: number[];
  primarySection?: KnowledgeSection | null;
}

export interface KnowledgeIngestResult {
  document: KnowledgeDocument;
  chunkCount: number;
  embeddedCount: number;
  skippedCount: number;
  embedded: boolean;
  searchable: boolean;
}

/** Extension check, mirroring the server's. Saves a doomed round trip. */
export function isSupportedKnowledgeFile(fileName: string): boolean {
  const lower = fileName.toLowerCase();
  return KNOWLEDGE_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

/** Reads a File into base64 without pulling the whole thing through a string. */
export function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error("Could not read the file"));
    reader.onload = () => {
      const result = String(reader.result ?? "");
      // A data: URL prefix precedes the payload; the API wants only the payload.
      const comma = result.indexOf(",");
      resolve(comma >= 0 ? result.slice(comma + 1) : result);
    };
    reader.readAsDataURL(file);
  });
}

export async function listKnowledgeDocuments(): Promise<
  ApiResponse<{ documents: KnowledgeDocument[]; total: number }>
> {
  return request("/knowledge/documents");
}

export async function getKnowledgeDocument(
  id: string
): Promise<ApiResponse<{ document: KnowledgeDocument }>> {
  return request(`/knowledge/documents/${id}`);
}

export async function getKnowledgeChunks(
  id: string
): Promise<ApiResponse<{ documentId: string; chunks: KnowledgeChunk[]; total: number }>> {
  return request(`/knowledge/documents/${id}/chunks`);
}

export async function deleteKnowledgeDocument(
  id: string
): Promise<ApiResponse<{ id: string; deleted: boolean }>> {
  return request(`/knowledge/documents/${id}`, { method: "DELETE" });
}

export async function uploadKnowledgeDocument(input: {
  fileName: string;
  content: string;
  mimeType?: string;
  source?: string;
  title?: string;
}): Promise<ApiResponse<KnowledgeIngestResult>> {
  return request("/knowledge/documents", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export async function searchKnowledge(
  query: string,
  options?: { topK?: number; similarityThreshold?: number }
): Promise<
  ApiResponse<{
    query: string;
    results: KnowledgeSearchHit[];
    resultCount: number;
    topK: number;
    similarityThreshold: number;
    emptyQuery: boolean;
  }>
> {
  return request("/knowledge/search", {
    method: "POST",
    body: JSON.stringify({ query, ...(options ?? {}) }),
  });
}

// ---------------------------------------------------------------------------
// Sprint 4.6 — Meta Ads panel
//
// Account context comes from the dashboard router; anomalies, diagnosis,
// evidence and recommendations all come from the Phase 11.5–11.9 endpoints
// that already existed. The panel is READ-ONLY: nothing here can execute a
// recommendation, and the execute endpoint is deliberately not wrapped.
// ---------------------------------------------------------------------------

export interface MetaAccountContext {
  accountId: string;
  name: string | null;
  currency: string | null;
  timezone: string | null;
  status: string | null;
}

export async function getMetaAccount(): Promise<ApiResponse<{ account: MetaAccountContext }>> {
  return request("/dashboard/meta/account");
}

export interface RecommendationSummary {
  id: string;
  accountId?: string;
  status: string;
  actionType?: string;
  entityType?: string;
  entityId?: string;
  entityName?: string | null;
  rationale?: string | null;
  createdAt?: string;
  expiresAt?: string | null;
  [key: string]: unknown;
}

export interface RecommendationListResponse {
  success: boolean;
  items?: RecommendationSummary[];
  total?: number;
  error?: ApiError;
  timestamp: string;
}

export async function listRecommendations(options?: {
  status?: string;
  limit?: number;
}): Promise<RecommendationListResponse> {
  const qs = new URLSearchParams();
  if (options?.status) qs.set("status", options.status);
  if (options?.limit) qs.set("limit", String(options.limit));
  const suffix = qs.toString() ? `?${qs.toString()}` : "";
  return request(`/recommendations${suffix}`);
}

// ---------------------------------------------------------------------------
// Sprint 8 — Voice.
//
// Two stateless transformations. Neither carries conversation state: the
// transcript returned here is sent through `sendChatMessage` like any typed
// message, so voice inherits routing, memory, approvals and audit rather than
// re-implementing them.
// ---------------------------------------------------------------------------

export interface VoiceStatus {
  enabled: boolean;
  sttModel: string;
  ttsModel: string;
  voice: string;
  maxAudioBytes: number;
  maxTtsChars: number;
  canConfirmApprovals: boolean;
}

export async function getVoiceStatus(): Promise<ApiResponse<VoiceStatus>> {
  return request("/voice/status");
}

export async function transcribeAudio(
  input: {
    audio: string;
    mimeType: string;
    durationMs?: number;
    conversationId?: string;
    /** Correlates the client's turn with the server's audit row. */
    requestId?: string;
  },
  signal?: AbortSignal
): Promise<ApiResponse<{ text: string; empty: boolean; model: string; latencyMs?: number }>> {
  return request("/voice/transcribe", {
    method: "POST",
    ...(signal ? { signal } : {}),
    body: JSON.stringify(input),
  });
}

export async function synthesizeSpeech(
  input: {
    text: string;
    conversationId?: string;
    requestId?: string;
  },
  signal?: AbortSignal
): Promise<
  ApiResponse<{
    audio: string;
    mimeType: string;
    model: string;
    voice: string;
    format: string;
    characterCount: number;
    latencyMs?: number;
  }>
> {
  return request("/voice/speak", {
    method: "POST",
    ...(signal ? { signal } : {}),
    body: JSON.stringify(input),
  });
}

// ---------------------------------------------------------------------------
// UI V2 — Agents and Activity
//
// Both are read-only windows on data the server already owned but never
// exposed. `registered` is the field that matters on an agent: four of the
// eight register only when their integration is configured, so a UI that
// showed policy alone would claim capabilities this deployment does not have.
// ---------------------------------------------------------------------------

export type AgentAvailability = "AVAILABLE" | "UNAVAILABLE";

export interface AgentSummary {
  agentId: string;
  domain: string;
  description: string;
  allowedTools: string[];
  /**
   * VO-3.1 — the same tools with their declared risk, from the registry that
   * gates execution. Optional: an older API sends only `allowedTools`.
   */
  tools?: Array<{ id: string; risk?: string }>;
  toolCount: number;
  writesRequireApproval: boolean;
  clientSelectable: boolean;
  registered: boolean;
  availability: AgentAvailability;
}

// ---------------------------------------------------------------------------
// VO-3.1 — the office's per-agent read
// ---------------------------------------------------------------------------

/** One task as the office's agent read reports it. */
export interface OfficeTaskView {
  taskId: string;
  title: string;
  status: string;
  executionId: string | null;
  toolId: string | null;
  toolRisk: string | null;
  assignedAt: string | null;
  startedAt: string | null;
  scheduledAt: string | null;
  claimed: boolean;
  finishedAt: string | null;
  error: string | null;
}

export interface OfficeAgentWork {
  agentId: string;
  active: OfficeTaskView | null;
  queuedCount: number;
  lastCompleted: OfficeTaskView | null;
  lastFailed: OfficeTaskView | null;
  pendingApprovals: { count: number; newestAt: string; toolId: string; expiresAt: string } | null;
}

export interface OfficeAgentWorkView {
  agents: OfficeAgentWork[];
  approvalsRead: boolean;
  generatedAt: string;
}

/** What each agent is doing, for the caller only. Read-only. */
export async function getOfficeAgentWork(): Promise<ApiResponse<OfficeAgentWorkView>> {
  return request("/office/agent-work");
}

export async function listAgents(): Promise<
  ApiResponse<{ agents: AgentSummary[]; total: number; registeredCount: number }>
> {
  return request("/agents");
}

export type ActivityResult = "success" | "failure" | "rejected" | "pending";

export interface ActivityEntry {
  id: string;
  timestamp: string;
  action: string;
  result: ActivityResult;
  agentId?: string;
  toolId?: string;
  traceId?: string;
  executionId?: string;
  durationMs?: number;
}

export interface ActivityFilters {
  limit?: number;
  agentId?: string;
  toolId?: string;
  action?: string;
  result?: ActivityResult;
  startDate?: string;
  endDate?: string;
}

export async function listActivity(
  filters: ActivityFilters = {}
): Promise<ApiResponse<{ entries: ActivityEntry[]; count: number; limit: number }>> {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(filters)) {
    if (value !== undefined && value !== null && String(value).length > 0) {
      params.set(key, String(value));
    }
  }
  const query = params.toString();
  return request(`/activity${query ? `?${query}` : ""}`);
}

// ---------------------------------------------------------------------------
// UI V2 — System health
//
// These three routes return BARE JSON with no {success, data} envelope, so they
// deliberately bypass `request()`. A client that unwrapped `data` would read
// undefined and report a healthy service as unknown.
// ---------------------------------------------------------------------------

export interface HealthReport {
  status: string;
  state?: string;
  service?: string;
  uptime?: number;
  checks?: Record<string, string>;
  timestamp?: string;
}

async function bareGet(path: string): Promise<{ ok: boolean; body: HealthReport | null }> {
  try {
    const res = await fetch(`${API_BASE}${path}`);
    return { ok: res.ok, body: (await res.json()) as HealthReport };
  } catch {
    return { ok: false, body: null };
  }
}

export async function getHealth(): Promise<{ ok: boolean; body: HealthReport | null }> {
  return bareGet("/health");
}

export async function getReadiness(): Promise<{ ok: boolean; body: HealthReport | null }> {
  return bareGet("/health/ready");
}

export interface CapabilityStatus {
  service: string;
  uptimeSeconds: number;
  capabilities: {
    knowledgeBase: boolean;
    retrieval: boolean;
    memory: boolean;
    embeddings: boolean;
    metaAds: boolean;
  };
}

export async function getCapabilityStatus(): Promise<ApiResponse<CapabilityStatus>> {
  return request("/dashboard/status");
}

// ---------------------------------------------------------------------------
// UI V2 — Integrations
//
// Google has a status route. WhatsApp and n8n do NOT: their whole router is
// unmounted when the integration is unconfigured, so every call 404s. That is
// why each helper below reports a `configured` flag derived from the response
// rather than throwing — "not deployed" is a state the UI must render calmly,
// not an error.
// ---------------------------------------------------------------------------

export interface GoogleStatus {
  configured: boolean;
  connected: boolean;
  account: { email: string; scopes: string[]; connectedAt?: string; expiresAt?: string } | null;
}

export async function getGoogleStatus(): Promise<ApiResponse<GoogleStatus>> {
  return request("/google/status");
}

export async function connectGoogle(): Promise<ApiResponse<{ authUrl: string }>> {
  return request("/google/connect", { method: "POST" });
}

export async function disconnectGoogle(): Promise<
  ApiResponse<{ disconnected: boolean; revokedAtGoogle?: boolean; reason?: string }>
> {
  return request("/google/disconnect", { method: "POST" });
}

export interface WhatsAppMessage {
  id: string;
  providerMessageId: string;
  waId: string;
  direction: string;
  type: string;
  body: string | null;
  status: string;
  timestamp: string;
}

export async function listWhatsAppMessages(
  limit = 50
): Promise<ApiResponse<{ messages: WhatsAppMessage[]; count: number }>> {
  return request(`/whatsapp/messages?limit=${encodeURIComponent(String(limit))}`);
}

export interface N8nWorkflow {
  id: string;
  name: string;
  isActive: boolean;
  createdAt: string;
}

export interface N8nExecution {
  id: string;
  workflowId: string;
  status: string;
  remoteExecutionId: string | null;
  resultSummary: string | null;
  errorCode: string | null;
  traceId: string | null;
  triggeredAt: string;
  completedAt: string | null;
  /** UEE-4.2B — when the 30-minute sweep timed the run out; kept after a late callback settles it. */
  timedOutAt?: string | null;
}

export async function listN8nWorkflows(): Promise<
  ApiResponse<{ workflows: N8nWorkflow[]; count: number }>
> {
  return request("/n8n/workflows");
}

export async function listN8nExecutions(
  limit = 50
): Promise<ApiResponse<{ executions: N8nExecution[]; count: number }>> {
  return request(`/n8n/executions?limit=${encodeURIComponent(String(limit))}`);
}

// ---------------------------------------------------------------------------
// Phase 18.2 — the n8n workflow library (`/api/v1/n8n/library`).
//
// These mirror the views in `@jarvis/core` (automation-library.ts), which the
// web app may not import from the root. Nothing here names an Organization,
// an instance or a cursor: the server takes all of them from the session, and
// refuses a request that tries (REQUEST_SCOPE_REFUSED).
// ---------------------------------------------------------------------------

export type LibraryState = "never_synced" | "running" | "partial" | "complete" | "failed";
export type LibraryRunStatus = "RUNNING" | "PARTIAL" | "COMPLETE" | "FAILED";
export type LibraryChainStatus = "RUNNING" | "COMPLETE" | "STOPPED" | "INTERRUPTED";
export type LibraryPresenceFilter = "current" | "present" | "missing" | "removed" | "all";

export interface LibraryWorkflow {
  externalId: string;
  name: string;
  active: boolean;
  remoteCreatedAt: string | null;
  remoteUpdatedAt: string | null;
  versionId: string | null;
  tags: string[] | null;
  nodeTypes: string[] | null;
  nodeCount: number | null;
  presence: "present" | "missing" | "removed";
  firstSeenAt: string;
  lastSeenAt: string;
  missingSince: string | null;
  removedAt: string | null;
}

export interface LibraryWorkflowPage {
  items: LibraryWorkflow[];
  page: number;
  limit: number;
  total: number;
  totalPages: number;
}

export interface LibraryRun {
  runId: string;
  status: LibraryRunStatus;
  resumed: boolean;
  pagesFetched: number;
  recordsObserved: number;
  created: number;
  updated: number;
  unchanged: number;
  rejected: number;
  markedMissing: number;
  markedRemoved: number;
  failure: { code: string; message: string } | null;
  startedAt: string;
  finishedAt: string | null;
}

export interface LibraryContinuation {
  chainId: string;
  status: LibraryChainStatus;
  stop: { code: string; message: string } | null;
  runFailure: { code: string; message: string } | null;
  runs: number;
  pages: number;
  recordsObserved: number;
  limits: { maxRuns: number; maxPages: number; deadlineAt: string };
  startedAt: string;
  finishedAt: string | null;
}

export interface LibraryStatus {
  configured: boolean;
  state: LibraryState;
  /** The server's answer to "may I start a sync?" for this reader, now. */
  canSync: boolean;
  catalog: { present: number; missing: number; removed: number };
  currentScan: { pagesFetched: number; recordsObserved: number; startedAt: string } | null;
  lastCompleteScan: { completedAt: string; records: number } | null;
  runs: LibraryRun[];
  continuation: LibraryContinuation | null;
}

export type LibrarySyncStarted =
  | { mode: "run"; runId: string; resumed: boolean; state: "running" }
  | { mode: "continue"; chainId: string; existing: boolean; state: "running" | LibraryChainStatus };

export interface LibraryWorkflowQuery {
  page?: number;
  limit?: number;
  search?: string;
  active?: boolean;
  presence?: LibraryPresenceFilter;
}

export async function getWorkflowLibraryStatus(signal?: AbortSignal): Promise<ApiResponse<LibraryStatus>> {
  return request("/n8n/library/status", signal ? { signal } : {});
}

export async function listWorkflowLibrary(
  query: LibraryWorkflowQuery = {},
  signal?: AbortSignal
): Promise<ApiResponse<LibraryWorkflowPage>> {
  const params = new URLSearchParams();
  if (query.page !== undefined) params.set("page", String(query.page));
  if (query.limit !== undefined) params.set("limit", String(query.limit));
  if (query.search && query.search.trim().length > 0) params.set("search", query.search.trim());
  if (query.active !== undefined) params.set("active", String(query.active));
  if (query.presence) params.set("presence", query.presence);
  const qs = params.toString();
  return request(`/n8n/library/workflows${qs ? `?${qs}` : ""}`, signal ? { signal } : {});
}

// Phase 18.3B — one entry's sanitized structure, and trigger allow-list
// proposals. Mirrors `LibraryInspectionView` & co. in `@jarvis/core`
// (automation-inspection.ts). Nothing here carries a parameter, a credential,
// an input name or a URL: the server never sends one.

export type LibraryTriggerKind =
  | "webhook" | "schedule" | "manual" | "form" | "chat" | "sub_workflow" | "error_handler" | "email" | "n8n_event" | "app_event";

export interface LibraryInspection {
  entryId: string;
  name: string;
  active: boolean;
  presence: "present" | "missing" | "removed";
  versionId: string | null;
  observedAt: string;
  trigger: { status: "derived" | "none_found" | "unavailable"; kinds: Array<{ kind: LibraryTriggerKind; nodeType: string }> };
  nodeTypes: { status: "available" | "partial" | "unavailable"; items: string[]; count: number | null };
  integrations: { status: "derived" | "unavailable"; categories: Array<{ category: string; nodeTypes: string[] }>; unrecognized: string[] };
  inputs: { available: false; reason: string };
  stale: { stale: boolean; reason: string | null };
  limitations: string[];
  inspectedAt: string;
  source: "catalog";
  allowlist: { status: "not_on_allowlist" | "on_allowlist" | "on_allowlist_other_version"; registeredVersionId: string | null };
  proposal: {
    status: "none" | "awaiting_approval" | "approved" | "rejected" | "expired" | "used";
    approvalId: string | null;
    versionId: string | null;
  } | null;
  canPropose: boolean;
  proposeBlockedReason: string | null;
}

export interface LibraryAllowlistProposal {
  approvalId: string;
  existing: boolean;
  status: "awaiting_approval" | "approved";
  entryId: string;
  versionId: string;
  expiresAt: string;
}

export interface LibraryAllowlistApplied {
  entryId: string;
  versionId: string;
  outcome: "created" | "unchanged" | "updated";
}

export async function getWorkflowInspection(entryId: string): Promise<ApiResponse<LibraryInspection>> {
  return request(`/n8n/library/workflows/${encodeURIComponent(entryId)}/inspection`);
}

/** Asks for the entry to go on YOUR trigger allow-list. Another owner or admin approves; nothing changes yet. */
export async function proposeWorkflowForAllowlist(entryId: string): Promise<ApiResponse<LibraryAllowlistProposal>> {
  return request(`/n8n/library/workflows/${encodeURIComponent(entryId)}/allowlist-proposals`, {
    method: "POST",
    body: JSON.stringify({}),
  });
}

/** Adds it, once another owner or admin approved the proposal. An on-screen action only. */
export async function applyWorkflowAllowlistProposal(
  entryId: string,
  approvalId: string
): Promise<ApiResponse<LibraryAllowlistApplied>> {
  return request(
    `/n8n/library/workflows/${encodeURIComponent(entryId)}/allowlist-proposals/${encodeURIComponent(approvalId)}/apply`,
    { method: "POST", body: JSON.stringify({}) }
  );
}

// Phase 18.4 — workflow planning (`/api/v1/n8n/planning`). Drafts live in
// JARVIS; none of these reaches n8n, and there is no call that deploys,
// activates, runs or publishes a workflow.

export interface PlanningRequestBody {
  goal: string;
  trigger?: string;
  services?: string[];
  integrations?: string[];
  inputs?: string[];
  outcome?: string;
}

export async function matchWorkflows(body: PlanningRequestBody): Promise<ApiResponse<PlanningMatchView>> {
  return request("/n8n/planning/match", { method: "POST", body: JSON.stringify(body) });
}

export async function listWorkflowDrafts(page = 1): Promise<ApiResponse<DraftListPage>> {
  return request(`/n8n/planning/drafts?page=${page}&limit=20`);
}

export async function createWorkflowDraft(
  body: PlanningRequestBody & { kind: "new" | "customization"; sourceEntryId?: string; overrideReuse?: boolean }
): Promise<ApiResponse<{ draft: DraftView; existing: boolean }>> {
  return request("/n8n/planning/drafts", { method: "POST", body: JSON.stringify(body) });
}

export async function getWorkflowDraft(draftId: string, version?: number): Promise<ApiResponse<DraftView>> {
  return request(`/n8n/planning/drafts/${encodeURIComponent(draftId)}${version ? `?version=${version}` : ""}`);
}

/** A new version, from the version shown. Earlier versions never change. */
export async function reviseWorkflowDraft(
  draftId: string,
  baseVersion: number,
  answers: Record<string, string>
): Promise<ApiResponse<{ draft: DraftView; unchanged: boolean }>> {
  return request(`/n8n/planning/drafts/${encodeURIComponent(draftId)}/versions`, {
    method: "POST",
    body: JSON.stringify({ baseVersion, answers }),
  });
}

/**
 * Starts a sync. `idempotencyKey` names ONE click: a retry of the same click
 * returns the same chain, and a new click gets a new key.
 */
export async function startWorkflowLibrarySync(options: {
  continueUntilComplete?: boolean;
  restart?: boolean;
  idempotencyKey?: string;
}): Promise<ApiResponse<LibrarySyncStarted>> {
  return request("/n8n/library/sync", {
    method: "POST",
    body: JSON.stringify({
      ...(options.continueUntilComplete ? { continueUntilComplete: true } : {}),
      ...(options.restart ? { restart: true } : {}),
      ...(options.idempotencyKey ? { idempotencyKey: options.idempotencyKey } : {}),
    }),
  });
}

/**
 * True when a failed response means "this integration is not deployed" rather
 * than "something went wrong".
 *
 * The unconfigured routers are not mounted at all, so the request falls through
 * to the terminal 404 handler.
 */
export function isNotDeployed(error?: ApiError): boolean {
  return error?.code === "NOT_FOUND";
}

// ---------------------------------------------------------------------------
// UI V2 — Google sign-in.
//
// Availability is a SERVER fact, not a build-time flag: the routes are mounted
// only when the OAuth client credentials exist, so a 404 here is the honest
// answer that the channel is unprovisioned. Asking avoids the failure mode
// where a web env var says "enabled" and the exchange then dies at the token
// endpoint — the button is shown only when it can actually complete.
// ---------------------------------------------------------------------------

export async function getGoogleSignInEnabled(): Promise<boolean> {
  try {
    const res = await fetch(`${API_BASE}/auth/google/status`, {
      credentials: "include",
    });
    if (!res.ok) return false;
    const body: ApiResponse<{ enabled: boolean }> = await res.json();
    return body.success === true && body.data?.enabled === true;
  } catch {
    return false;
  }
}

/**
 * The URL that begins the flow.
 *
 * A full-page navigation, never fetch/XHR: the browser has to follow redirects
 * to accounts.google.com and back, and a cross-origin fetch cannot do that.
 */
export function googleSignInStartUrl(next = "/dashboard"): string {
  return `${API_BASE}/auth/google/start?next=${encodeURIComponent(next)}`;
}

// ---------------------------------------------------------------------------
// UI V2 — Agent Credential Center.
//
// The server never returns a stored secret, so there is no type here that can
// hold one. `values` carries a mask for secret fields and the real value only
// for non-secret ones (an ad account id), which is what lets the UI show WHICH
// account is configured without ever re-rendering a token.
// ---------------------------------------------------------------------------

export type CredentialStatus =
  | "CONNECTED"
  | "CONFIGURED"
  | "NOT_CONNECTED"
  | "CONFIGURATION_REQUIRED"
  /**
   * A stored credential was tested and the provider accepted it, but nothing
   * JARVIS runs uses it. Never CONNECTED: the tools do not run on it.
   */
  | "VERIFIED_NOT_USED"
  | "INVALID"
  // Phase 2A: states the older vocabulary had to hide. The same classification
  // the Integration Center uses; the server decides, this only names them.
  | "PERMISSION_MISSING"
  | "NEEDS_REAUTH"
  | "VERIFICATION_UNAVAILABLE";

/** What the last check reached: the provider, or only the stored connection. */
export type VerificationBasis = "provider" | "stored_state";

export interface CredentialField {
  name: string;
  label: string;
  kind: "secret" | "text";
  required: boolean;
  placeholder?: string;
  help?: string;
}

export interface CredentialProvider {
  id: string;
  label: string;
  /** How it is configured, which decides what the UI may offer. */
  kind: "form" | "oauth" | "server-managed";
  description: string;
  testable: boolean;
  fields: CredentialField[];
  status: CredentialStatus;
  detail: string;
  /** What the RUNNING system is using, which may differ from what is stored. */
  effectiveSource: string;
  values?: Record<string, string>;
  connectUrl?: string;
  /** The shared classification of this integration's state, and its plain words. */
  statusKind?: string;
  statusLabel?: string;
  /** Null when nothing has been checked recently: "not recently verified". */
  verifiedBy?: VerificationBasis | null;
}

export interface CredentialTestResult {
  status: CredentialStatus;
  detail: string;
  checkedAt: string;
  verifiedBy?: VerificationBasis | null;
}

export async function listCredentials(): Promise<
  ApiResponse<{ providers: CredentialProvider[] }>
> {
  return request("/credentials");
}

export async function saveCredentials(
  provider: string,
  values: Record<string, string>
): Promise<ApiResponse<CredentialProvider>> {
  return request(`/credentials/${provider}`, {
    method: "PUT",
    body: JSON.stringify(values),
  });
}

export async function testCredentials(
  provider: string
): Promise<ApiResponse<CredentialTestResult>> {
  return request(`/credentials/${provider}/test`, { method: "POST" });
}

export async function removeCredentials(
  provider: string
): Promise<ApiResponse<CredentialProvider>> {
  return request(`/credentials/${provider}`, { method: "DELETE" });
}

// ---------------------------------------------------------------------------
// V3 — Command Center.
//
// Every live value arrives wrapped in { value, meta }. The meta is not optional
// decoration: it is how the UI knows whether it may present a number as current.
// There is deliberately no helper that unwraps `value` on its own, because that
// helper is exactly how a stale price ends up rendered as live.
// ---------------------------------------------------------------------------

export type Freshness = "LIVE" | "DELAYED" | "STALE" | "UNAVAILABLE";

export interface ProviderMeta {
  freshness: Freshness;
  observedAt: string;
  ageSeconds: number;
  source: string;
  reason?: string;
  cached?: boolean;
}

/** A value that may not exist on this machine, with the reason it does not. */
export interface Maybe<T> {
  value: T | null;
  reason?: string;
}

export interface Live<T> {
  value: T | null;
  meta: ProviderMeta;
}

export interface WeatherNow {
  temperatureC: number;
  feelsLikeC: number | null;
  humidityPct: number | null;
  windKph: number | null;
  precipitationMm: number | null;
  code: number;
  isDay: boolean;
  sunrise: string | null;
  sunset: string | null;
  location: { latitude: number; longitude: number; timezone: string; label?: string };
  forecast: Array<{ date: string; minC: number; maxC: number; code: number }>;
}

export interface CryptoQuote {
  id: string;
  symbol: string;
  name: string;
  price: number;
  changePct24h: number | null;
  marketCapRank: number;
}

export interface IndexQuote {
  symbol: string;
  name: string;
  value: number;
  change: number | null;
  changePct: number | null;
  marketState?: "OPEN" | "CLOSED" | "PRE_OPEN" | "UNKNOWN";
}

export interface Place {
  name: string;
  latitude: number;
  longitude: number;
  type?: string;
  /**
   * Google's stable id for the place, when Google resolved it. Pass it back
   * for routing rather than the display name — "Gondia" is a city, a district
   * and a station, and the id is the only way to say which one.
   *
   * Absent on OpenStreetMap results.
   */
  placeId?: string;
  attribution: string;
}

export interface RouteResult {
  from: Place;
  to: Place;
  distanceKm: number;
  durationMinutes: number;
  geometry?: Array<[number, number]>;
  attribution: string;
}

export interface SystemSnapshot {
  at: string;
  cpu: { loadPct: Maybe<number>; cores: number; model: string; temperatureC: Maybe<number> };
  memory: { usedPct: number; usedBytes: number; totalBytes: number; availableBytes: number };
  gpu: {
    model: Maybe<string>;
    utilizationPct: Maybe<number>;
    memoryUsedMB: Maybe<number>;
    temperatureC: Maybe<number>;
  };
  disk: Maybe<{ usedPct: number; usedBytes: number; totalBytes: number; mount: string }>;
  network: Maybe<{ rxBytesPerSec: number; txBytesPerSec: number; iface: string }>;
  uptimeSeconds: number;
  containerized: boolean;
}

/** The creator stamp JARVIS puts on work it recorded itself. */
export const JARVIS_TASK_CREATOR = "jarvis";

export type TaskLifecycleStatus =
  | "PENDING"
  | "RUNNING"
  | "COMPLETED"
  | "FAILED"
  /**
   * V2.3 - the run was entered and its outcome cannot be determined.
   * NOT a failure: it may have completed externally. Never retried.
   */
  | "UNRESOLVED";

export interface TaskRecord {
  id: string;
  title: string;
  description: string | null;
  dueAt: string | null;
  priority: "LOW" | "NORMAL" | "HIGH" | string;
  completedAt: string | null;
  createdAt: string;
  /**
   * The lifecycle state. Always present on the wire; typed loosely because the
   * server owns this vocabulary and a value this client has not heard of must
   * render, not crash.
   */
  status?: TaskLifecycleStatus | string;
  /** `"jarvis"` for work JARVIS recorded; null for a todo typed by the user. */
  createdBy?: string | null;
  /** Scheduler V1 — when a PENDING work task becomes eligible to run. */
  scheduledAt?: string | null;
  startedAt?: string | null;
  /** Why a run failed, in the user's terms. Null unless status is FAILED. */
  error?: string | null;
  /** V2.1 — the run's id, which its audit row carries as `executionId`. */
  executionId?: string | null;
  /** VO-3.1 — the agent the work is assigned to, when, and the tool its run uses. */
  agentId?: string | null;
  assignedAt?: string | null;
  toolId?: string | null;
  claimedAt?: string | null;
}

/**
 * Whether this row is JARVIS's work rather than the user's todo.
 *
 * READ-ONLY IS A UI FACT HERE, NOT A SECURITY ONE. The server refuses a PATCH
 * or DELETE on these rows whatever the client sends; this predicate only stops
 * the dashboard offering a control that would come back 404. The rule in
 * AGENTS.md is that a control which cannot do anything is a lie about what the
 * page can change — so those rows render without one.
 */
export function isJarvisTask(task: TaskRecord): boolean {
  return task.createdBy === JARVIS_TASK_CREATOR;
}

export interface CommandCenterPreferences {
  clockMode?: "DIGITAL" | "ANALOG";
  hourFormat?: "12" | "24";
  weatherLocation?: { latitude: number; longitude: number; label?: string } | null;
  /**
   * Widget position, size and visibility. Repaired on read, never trusted raw.
   *
   * V4 stores grid coordinates. The V3 `{ size: { w, h } }` shape is still in
   * the database for anyone who saved one and is accepted here so it can be
   * migrated on read — see `normalizeLayout`.
   */
  layout?: Array<{
    id: string;
    x?: number;
    y?: number;
    w?: number;
    h?: number;
    /** V3 only. */
    size?: { w: number; h: number };
    hidden?: boolean;
  }>;
  /** Kept for preferences written by the first V3 build. */
  widgets?: string[];
  hiddenWidgets?: string[];
}

export interface CommandCenterCapabilities {
  weather: boolean;
  crypto: boolean;
  indices: boolean;
  /** Geocoding and routing — always true (Google or OpenStreetMap). */
  geo: boolean;
  /** An INTERACTIVE map — needs a Google browser key, and has no fallback. */
  maps?: boolean;
  system: boolean;
  tasks: boolean;
}

const CC = "/command-center";

export async function getCapabilities(): Promise<ApiResponse<CommandCenterCapabilities>> {
  return request(`${CC}/capabilities`);
}

export async function getWeather(
  coords?: { latitude: number; longitude: number }
): Promise<ApiResponse<Live<WeatherNow>>> {
  const qs = coords ? `?lat=${coords.latitude}&lon=${coords.longitude}` : "";
  return request(`${CC}/weather${qs}`);
}

export async function getCrypto(count = 3): Promise<ApiResponse<Live<CryptoQuote[]>>> {
  return request(`${CC}/markets/crypto?count=${count}`);
}

export async function getIndices(): Promise<ApiResponse<Live<IndexQuote[]>>> {
  return request(`${CC}/markets/indices`);
}

export async function searchPlaces(
  query: string,
  near?: { latitude: number; longitude: number }
): Promise<ApiResponse<Live<Place[]>>> {
  const qs = new URLSearchParams({ q: query });
  if (near) {
    qs.set("lat", String(near.latitude));
    qs.set("lon", String(near.longitude));
  }
  return request(`${CC}/geo/search?${qs.toString()}`);
}

export async function getRoute(
  from: string,
  to: string,
  geometry = false,
  mode?: TravelMode,
  // Place IDs win over the strings when both are supplied, so a route runs
  // between exactly the places the user picked from the suggestion list.
  ids?: { fromPlaceId?: string; toPlaceId?: string }
): Promise<ApiResponse<Live<RouteResult>>> {
  const qs = new URLSearchParams({
    from,
    to,
    ...(geometry ? { geometry: "true" } : {}),
    ...(mode ? { mode } : {}),
    ...(ids?.fromPlaceId ? { fromPlaceId: ids.fromPlaceId } : {}),
    ...(ids?.toPlaceId ? { toPlaceId: ids.toPlaceId } : {}),
  });
  return request(`${CC}/geo/route?${qs.toString()}`);
}

export async function getSystemSnapshot(): Promise<ApiResponse<Live<SystemSnapshot>>> {
  return request(`${CC}/system`);
}

export async function listTasks(
  includeCompleted = false
): Promise<ApiResponse<{ tasks: TaskRecord[]; statusCounts?: TaskStatusCounts }>> {
  return request(`${CC}/tasks?includeCompleted=${includeCompleted}`);
}

/**
 * VO-1 — the task engine's work list.
 *
 * Deliberately NOT `listTasks` above: that one is the command centre's todo
 * list (`/command-center/tasks`) and is a different set of rows. This one is
 * `GET /api/v1/tasks`, the task engine's own list, which carries the real
 * PENDING / RUNNING / COMPLETED / FAILED lifecycle the Virtual Office reads.
 *
 * The server scopes it to the caller and limits it; no filter is supplied here
 * because the office needs the current queue and the recent completions.
 *
 * VO-2.1 — `tasks` is capped, so `count` (its length) is not "how many are
 * running". `statusCounts` is: the server counts every work task by state in
 * the database. It is optional only because an API older than VO-2.1 does not
 * send it; a reader validates it before trusting it.
 */
export async function listWorkTasks(): Promise<
  ApiResponse<{ tasks: TaskRecord[]; count: number; statusCounts?: TaskStatusCounts }>
> {
  return request("/tasks");
}

/** VO-2.1 — how many of the caller's work tasks are in each lifecycle state. */
export type TaskStatusCounts = Record<TaskLifecycleStatus, number>;

export async function createTask(input: {
  title: string;
  description?: string;
  dueAt?: string | null;
  priority?: "LOW" | "NORMAL" | "HIGH";
}): Promise<ApiResponse<{ task: TaskRecord }>> {
  return request(`${CC}/tasks`, { method: "POST", body: JSON.stringify(input) });
}

export async function updateTask(
  id: string,
  input: { completed?: boolean; title?: string; dueAt?: string | null; priority?: string }
): Promise<ApiResponse<{ task: TaskRecord }>> {
  return request(`${CC}/tasks/${id}`, { method: "PATCH", body: JSON.stringify(input) });
}

export async function deleteTask(id: string): Promise<ApiResponse<{ deleted: boolean }>> {
  return request(`${CC}/tasks/${id}`, { method: "DELETE" });
}

export async function getPreferences(): Promise<
  ApiResponse<{ preferences: CommandCenterPreferences }>
> {
  return request(`${CC}/preferences`);
}

export async function savePreferences(
  prefs: CommandCenterPreferences
): Promise<ApiResponse<{ preferences: CommandCenterPreferences }>> {
  return request(`${CC}/preferences`, { method: "PUT", body: JSON.stringify(prefs) });
}

// ---------------------------------------------------------------------------
// V3 — image understanding.
//
// Images take a different route from documents because they cannot be chunked
// directly: the server describes the image with a vision model and ingests THAT
// text through the ordinary knowledge pipeline. From the client's point of view
// the outcome is the same — a searchable, citable knowledge document.
// ---------------------------------------------------------------------------

export const SUPPORTED_IMAGE_TYPES = ["image/png", "image/jpeg", "image/webp", "image/gif"];
export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;

export interface ImageIngestResult {
  document: { id: string; title: string | null; fileName: string };
  description: string;
  chunkCount: number;
  searchable: boolean;
}

export async function uploadKnowledgeImage(input: {
  fileName: string;
  content: string;
  mimeType: string;
  question?: string;
}): Promise<ApiResponse<ImageIngestResult>> {
  return request("/knowledge/images", { method: "POST", body: JSON.stringify(input) });
}

// ---------------------------------------------------------------------------
// V3 — Google Maps.
//
// The browser key arrives from an authenticated endpoint rather than a build-
// time constant, so it is not in a static bundle. `serverGeoAvailable` tells
// the UI whether search and routing will be answered by Google or by
// OpenStreetMap, so results can be labelled truthfully either way.
// ---------------------------------------------------------------------------

export interface MapsConfig {
  browserKey: string | null;
  mapsAvailable: boolean;
  serverGeoAvailable: boolean;
  reason: string;
}

export type TravelMode = "driving" | "walking" | "cycling" | "transit";

export async function getMapsConfig(): Promise<ApiResponse<MapsConfig>> {
  return request("/command-center/maps/config");
}

/** Coordinates → an address, for the current-location label. */
export async function reverseGeocode(
  latitude: number,
  longitude: number
): Promise<ApiResponse<Live<Place>>> {
  return request(`/command-center/geo/reverse?lat=${latitude}&lon=${longitude}`);
}

/**
 * One type-ahead row.
 *
 * Exactly one of `placeId` and `place` is set. Google returns a Place ID that
 * must be resolved on selection; OpenStreetMap has no autocomplete product, so
 * its rows come from an ordinary search and already carry coordinates.
 */
export interface PlaceSuggestion {
  placeId?: string;
  description: string;
  primary: string;
  secondary?: string;
  type?: string;
  place?: Place;
}

/**
 * Type-ahead suggestions.
 *
 * DEBOUNCE THIS. Autocomplete is billed per request, and an undebounced input
 * fires one call per keystroke. The map widget debounces at 300ms and drops
 * responses that arrive out of order; any other caller must do the same.
 */
export async function autocompletePlaces(
  input: string,
  near?: { latitude: number; longitude: number },
  signal?: AbortSignal
): Promise<ApiResponse<Live<PlaceSuggestion[]>>> {
  const qs = new URLSearchParams({ q: input });
  if (near) {
    qs.set("lat", String(near.latitude));
    qs.set("lon", String(near.longitude));
  }
  return request(`${CC}/geo/autocomplete?${qs.toString()}`, signal ? { signal } : {});
}

/** A picked suggestion's Place ID → a place with coordinates. */
export async function resolvePlace(placeId: string): Promise<ApiResponse<Live<Place>>> {
  return request(`${CC}/geo/place/${encodeURIComponent(placeId)}`);
}

/**
 * Publishes the browser's position so the SERVER-side maps tools can use it.
 *
 * This is what makes "meri current location se Gondia ka route dikhao" work in
 * chat: the tools run on the server and cannot see the browser.
 *
 * The server holds it in memory for fifteen minutes, keyed on the authenticated
 * user, and never persists or logs it. Call `clearPublishedLocation` to revoke
 * it early.
 */
export async function publishLocation(coords: {
  latitude: number;
  longitude: number;
  accuracy?: number;
}): Promise<ApiResponse<{ accepted: boolean }>> {
  return request(`${CC}/geo/location`, {
    method: "POST",
    body: JSON.stringify(coords),
  });
}

/** Forgets the published position immediately. */
export async function clearPublishedLocation(): Promise<ApiResponse<{ cleared: boolean }>> {
  return request(`${CC}/geo/location`, { method: "DELETE" });
}

// ---------------------------------------------------------------------------
// Google Maps monthly usage.
//
// Counts only. This endpoint returns no key and no coordinates — there is
// nothing here that would be sensitive in a proxy log. `byUser` is present only
// for OWNER and ADMIN, and is omitted from the payload entirely otherwise
// rather than hidden in the client.
// ---------------------------------------------------------------------------

export interface MapsUsage {
  available: true;
  period: string;
  used: number;
  limit: number;
  percentUsed: number;
  level: "OK" | "WARNING" | "STRONG_WARNING" | "CRITICAL" | "BLOCKED";
  blocked: boolean;
  message: string;
  byService: Array<{ service: string; count: number }>;
  yourUsage: number;
  lastRequestAt: string | null;
  byUser?: Array<{ userId: string; count: number }>;
  note: string;
}

export interface MapsUsageUnavailable {
  available: false;
  reason: string;
}

export async function getMapsUsage(): Promise<
  ApiResponse<MapsUsage | MapsUsageUnavailable>
> {
  return request(`${CC}/maps/usage`);
}

// ---------------------------------------------------------------------------
// Integration Control Center.
//
// The unified read/test surface. Actions (connect, configure, disconnect) are
// NOT duplicated here: each integration carries the existing endpoint to call,
// so there is one write path to a credential rather than two.
//
// Nothing in these shapes can hold a secret. There is no token, key or webhook
// field — the server does not send one, and the type is the second control.
// ---------------------------------------------------------------------------

export type IntegrationHealth =
  | "CONNECTED"
  | "DEGRADED"
  | "UNVERIFIED"
  | "ERROR"
  | "NOT_CONNECTED"
  | "CONFIG_REQUIRED"
  | "NEEDS_REAUTH"
  | "DISABLED";

/**
 * Whether the integration is SET UP — a fact about stored configuration.
 *
 * Separate from health, which is whether it actually WORKS. Collapsing the two
 * is the bug the Integration Center exists to prevent: credentials being
 * present is not a working connection.
 */
export type IntegrationConnectionState =
  | "CONNECTED"
  | "NOT_CONNECTED"
  | "PARTIAL"
  | "NEEDS_REAUTH"
  | "DISABLED";

export type IntegrationCategory =
  | "google"
  | "maps"
  | "communication"
  | "automation"
  | "advertising"
  | "ai"
  | "data";

export type IntegrationConfigKind = "oauth" | "form" | "server-managed";

export type IntegrationCommand =
  | "list"
  | "status"
  | "connect"
  | "configure"
  | "validateConfig"
  | "testConnection"
  | "getPermissions"
  | "reconnect"
  | "enable"
  | "disable"
  | "disconnect"
  | "getHealth"
  | "getAudit"
  | "executeAction";

/**
 * One configuration field as the server reports it.
 *
 * `value` is only ever populated for NON-secret fields. A stored secret arrives
 * as `hasValue: true` plus a `masked` string of dots — there is no field on
 * this type that could carry the real value, which is the same structural
 * control the server-side type has.
 */
export interface IntegrationFieldState {
  name: string;
  label: string;
  kind: "secret" | "text" | "url" | "number" | "boolean";
  required: boolean;
  hasValue: boolean;
  masked: string | null;
  value: string | null;
  serverManaged: boolean;
  /** Stored but not used by any runtime code path — never present it as active. */
  notApplied?: boolean;
  help?: string;
}

export interface IntegrationPermission {
  id: string;
  label: string;
  granted: boolean;
  access: "read" | "write";
  service?: string;
}

export interface IntegrationActionSpec {
  id: string;
  label: string;
  available: boolean;
  writesExternally: boolean;
  toolId?: string;
}

export interface IntegrationUsage {
  used: number;
  limit: number;
  percentUsed: number;
  level: string;
  blocked: boolean;
}

export interface IntegrationAuditEntry {
  id: string;
  integration: string;
  command: string;
  result: "success" | "failure";
  at: string;
  detail?: string;
}

/**
 * One integration's full state.
 *
 * This is the SAME shape JARVIS receives for the same question — there is one
 * server-side type and one command service behind both. A field cannot exist
 * for the dashboard and be missing for the agent.
 */
export interface Integration {
  id: string;
  name: string;
  subtitle: string;
  category: IntegrationCategory;
  configKind: IntegrationConfigKind;

  connection: IntegrationConnectionState;
  health: IntegrationHealth;
  detail: string;

  /** Non-secret identifiers only — an account email, an account id, a base URL. */
  account: { label: string; detail?: string } | null;

  config: IntegrationFieldState[];
  configComplete: boolean;
  missingConfig: string[];

  permissions: IntegrationPermission[];
  actions: IntegrationActionSpec[];
  enabledServices: string[];

  usage: IntegrationUsage | null;

  lastTestedAt: string | null;
  lastSuccessfulSyncAt: string | null;
  lastError: string | null;

  /** What the most recent check reached. Absent: not recently verified. */
  verification?: { basis: VerificationBasis; outcome: string; checkedAt: string } | null;

  effectiveSource: string;
  supportedCommands: IntegrationCommand[];
  /** True only while the Enabled / Disabled switch is stored unreadably: show STATUS UNAVAILABLE and offer Repair. */
  stateUnreadable?: boolean;
}

export interface IntegrationCheckResult {
  health: IntegrationHealth;
  detail: string;
  checkedAt: string;
}

export async function listIntegrations(): Promise<
  ApiResponse<{ integrations: Integration[] }>
> {
  return request("/integrations");
}

export async function getIntegration(id: string): Promise<ApiResponse<Integration>> {
  return request(`/integrations/${id}`);
}

/** Runs a REAL connection test. Every provider's test is a read. */
export async function testIntegration(
  id: string
): Promise<ApiResponse<IntegrationCheckResult>> {
  return request(`/integrations/${id}/test`, { method: "POST" });
}

/**
 * Forgets the cached verdict for one integration.
 *
 * Called after connect / configure / disconnect so a card cannot keep showing
 * a result that predates the change.
 */
export async function refreshIntegration(
  id: string
): Promise<ApiResponse<Integration>> {
  return request(`/integrations/${id}/refresh`, { method: "POST" });
}

// ---------------------------------------------------------------------------
// The management verbs.
//
// Each one posts to the endpoint that the JARVIS tool of the same name reaches
// through its port. There is no client-side business logic here and there must
// never be: a check written in this file would be absent from the voice path.
// ---------------------------------------------------------------------------

/**
 * Begins OAuth consent. Returns a URL for the browser to follow.
 *
 * `accessLevel: "write"` requests the incremental WRITE upgrade for the named
 * services. It has to be passed explicitly and it has to be possible to pass:
 * the server has supported the upgrade since Phase 13, but this wrapper had no
 * parameter for it, so there was no way to reach it from the browser at all —
 * a user with an Ads-only connection could see "Gmail write permission is
 * missing" and had no control anywhere in the UI that could fix it.
 *
 * The scope set is still decided entirely by the SERVER from these service
 * names (`scopesForWriteUpgrade`). Nothing here names a scope, so the page
 * cannot ask for more access than the server intends.
 */
export async function connectIntegration(
  id: string,
  services?: string[],
  accessLevel?: "read" | "write"
): Promise<ApiResponse<{ authUrl: string; services: string[]; message: string; accessLevel?: string }>> {
  return request(`/integrations/${id}/connect`, {
    method: "POST",
    body: JSON.stringify({
      ...(services ? { services } : {}),
      ...(accessLevel ? { accessLevel } : {}),
    }),
  });
}

/**
 * Saves configuration.
 *
 * Secrets travel OUT of the browser here and never come back. A field the user
 * did not touch is posted as its mask, which the server reads as "unchanged"
 * rather than overwriting the stored value with dots.
 */
export async function configureIntegration(
  id: string,
  config: Record<string, string>
): Promise<ApiResponse<{ saved: string[]; missing: string[]; message: string; view?: Integration }>> {
  return request(`/integrations/${id}/config`, {
    method: "PUT",
    body: JSON.stringify({ config }),
  });
}

/** Validates without saving, using the same server-side validator. */
export async function validateIntegrationConfig(
  id: string,
  config?: Record<string, string>
): Promise<ApiResponse<{ valid: boolean; missing?: string[]; message: string }>> {
  return request(`/integrations/${id}/validate`, {
    method: "POST",
    body: JSON.stringify({ config: config ?? {} }),
  });
}

export async function getIntegrationPermissions(
  id: string
): Promise<ApiResponse<{ permissions: IntegrationPermission[]; message: string }>> {
  return request(`/integrations/${id}/permissions`);
}

export async function getIntegrationAudit(
  id: string,
  limit = 20
): Promise<ApiResponse<{ entries: IntegrationAuditEntry[]; message: string }>> {
  return request(`/integrations/${id}/audit?limit=${limit}`);
}

export async function reconnectIntegration(
  id: string
): Promise<ApiResponse<{ refreshed?: boolean; message: string; view?: Integration }>> {
  return request(`/integrations/${id}/reconnect`, { method: "POST" });
}

export async function setIntegrationEnabled(
  id: string,
  enabled: boolean
): Promise<ApiResponse<{ enabled: boolean; message: string; view?: Integration }>> {
  return request(`/integrations/${id}/${enabled ? "enable" : "disable"}`, { method: "POST" });
}

/** Removes credentials and revokes at the provider where it supports revocation. */
export async function disconnectIntegration(
  id: string
): Promise<ApiResponse<{ disconnected: boolean; message: string; view?: Integration }>> {
  return request(`/integrations/${id}`, { method: "DELETE" });
}

// ---------------------------------------------------------------------------
// Phase 12 — real read-only Gmail, Drive and Calendar.
//
// Every function here calls the endpoint that the identically-named JARVIS tool
// also reaches, through one backend service. There is no client-side business
// logic and there must never be: a check written here would be absent from the
// spoken path.
//
// These return the SERVER's envelope unchanged — `status` included — because
// `needs_reauth` and `provider_error` need different UI and only the server can
// tell them apart. No response carries a token; the normalized types have no
// field for one.
// ---------------------------------------------------------------------------

export type GoogleTaskStatus =
  | "ok"
  | "not_connected"
  | "needs_reauth"
  | "permission_missing"
  | "provider_error";

export interface GoogleTaskResult<T> {
  success: boolean;
  source: "gmail" | "drive" | "calendar";
  status: GoogleTaskStatus;
  data: T | null;
  message?: string;
  requiredAction?: string;
  requestId?: string;
}

export interface GmailMessageSummary {
  id: string;
  threadId: string;
  from: string;
  to: string[];
  subject: string;
  snippet: string;
  receivedAt: string;
  unread: boolean;
  hasAttachments: boolean;
  labels: string[];
}

export interface GmailMessageDetail extends GmailMessageSummary {
  /** Plain text. HTML-only messages are stripped server-side, never rendered. */
  body: string;
  attachments: Array<{ filename: string; mimeType: string; sizeBytes: number }>;
}

export interface GmailThread {
  id: string;
  subject: string;
  messageCount: number;
  messages: GmailMessageSummary[];
}

export interface GmailListResult {
  messages: GmailMessageSummary[];
  estimatedTotal: number | null;
  nextPageToken: string | null;
}

export interface DriveFile {
  id: string;
  name: string;
  mimeType: string;
  kind: string;
  modifiedAt: string;
  createdAt: string | null;
  sizeBytes: number | null;
  owners: string[];
  webViewLink: string | null;
  shared: boolean;
  trashed: boolean;
}

export interface DriveListResult {
  files: DriveFile[];
  nextPageToken: string | null;
}

export interface CalendarEvent {
  id: string;
  summary: string;
  description: string | null;
  location: string | null;
  start: string;
  end: string;
  allDay: boolean;
  status: string;
  organizer: string | null;
  attendees: Array<{ email: string; responseStatus: string; optional: boolean }>;
  htmlLink: string | null;
  calendarId: string;
}

export interface CalendarListResult {
  events: CalendarEvent[];
  from: string;
  to: string;
  nextPageToken: string | null;
}

/**
 * Calls a Workspace endpoint and returns the envelope.
 *
 * A non-2xx is NOT an exception here: the server answers 409 for
 * `not_connected` and 403 for `permission_missing`, and both bodies carry the
 * remedy the UI needs to render. Throwing would discard exactly the
 * information that makes those states actionable.
 */
async function workspaceRequest<T>(path: string): Promise<GoogleTaskResult<T>> {
  const raw = await request<GoogleTaskResult<T>>(path);

  // A readable 2xx body IS the task envelope: `request` returns it unwrapped.
  // Taking `.data` from it would hand the panels the payload with no status.
  if ("status" in raw) return raw as unknown as GoogleTaskResult<T>;

  // Otherwise the envelope is under `data` (a non-2xx), or the HTTP layer itself
  // failed, and a provider_error is synthesised so callers have one shape.
  const body = (raw as { data?: GoogleTaskResult<T> }).data;
  if (body && typeof body === "object" && "status" in body) return body;

  return {
    success: false,
    source: "gmail",
    status: "provider_error",
    data: null,
    message: raw.error?.message ?? "The request could not be completed.",
  };
}

export const listUnreadGmail = (limit = 10) =>
  workspaceRequest<GmailListResult>(`/workspace/gmail/unread?limit=${limit}`);

export const searchGmail = (query: string, limit = 10) =>
  workspaceRequest<GmailListResult>(
    `/workspace/gmail/search?q=${encodeURIComponent(query)}&limit=${limit}`
  );

export const getGmailMessage = (id: string) =>
  workspaceRequest<GmailMessageDetail>(`/workspace/gmail/messages/${encodeURIComponent(id)}`);

export const getGmailThread = (id: string) =>
  workspaceRequest<GmailThread>(`/workspace/gmail/threads/${encodeURIComponent(id)}`);

export const searchDriveFiles = (query: string, limit = 10) =>
  workspaceRequest<DriveListResult>(
    `/workspace/drive/search?q=${encodeURIComponent(query)}&limit=${limit}`
  );

export const listRecentDriveFiles = (limit = 10) =>
  workspaceRequest<DriveListResult>(`/workspace/drive/recent?limit=${limit}`);

export const getDriveFileMetadata = (id: string) =>
  workspaceRequest<DriveFile>(`/workspace/drive/files/${encodeURIComponent(id)}`);

export const listUpcomingCalendarEvents = (limit = 10, windowDays = 7) =>
  workspaceRequest<CalendarListResult>(
    `/workspace/calendar/upcoming?limit=${limit}&windowDays=${windowDays}`
  );

export const getCalendarEvent = (id: string, calendarId?: string) =>
  workspaceRequest<CalendarEvent>(
    `/workspace/calendar/events/${encodeURIComponent(id)}${
      calendarId ? `?calendarId=${encodeURIComponent(calendarId)}` : ""
    }`
  );

// ---------------------------------------------------------------------------
// Phase 13 — executing an approved Google write.
//
// There is ONE execution endpoint and this is the only client for it. The
// approve/reject actions stay on the existing approval client, because approval
// is one concept in this system with one durable store.
// ---------------------------------------------------------------------------

export type GoogleWriteVerification =
  | "verified"
  | "verification_failed"
  | "provider_reported"
  | "verification_unavailable"
  | "indeterminate"
  | "failed";

export interface GoogleWriteExecuteResult {
  success: boolean;
  source: "gmail" | "drive" | "calendar";
  action: string;
  status: GoogleTaskStatus;
  verification: GoogleWriteVerification;
  /** Normalized provider result. Never a raw payload, never a token. */
  data: unknown;
  message?: string;
  requiredAction?: string;
  requestId: string;
  /** Audit row reference, so a user can cite what happened. */
  auditRef?: string;
  /** True only when a retry is genuinely safe. Usually false. */
  retrySafe: boolean;
}

export interface GoogleWriteDetail {
  approvalId: string;
  action: string;
  status: string;
  expired: boolean;
  /** The single condition under which Execute can succeed. */
  executable: boolean;
  plan: Record<string, unknown>;
}

/**
 * Executes an APPROVED Google write.
 *
 * Returns the envelope unchanged, including `verification` — the UI must be
 * able to say "done and confirmed" differently from "done, not confirmed" and
 * differently again from "done, but the re-read disagreed".
 */
export async function executeGoogleWrite(
  approvalId: string
): Promise<ApiResponse<GoogleWriteExecuteResult>> {
  return request(`/integrations/google/writes/${encodeURIComponent(approvalId)}/execute`, {
    method: "POST",
  });
}

/** Reads a plan and whether it is currently executable. */
export async function getGoogleWriteDetail(
  approvalId: string
): Promise<ApiResponse<GoogleWriteDetail>> {
  return request(`/integrations/google/writes/${encodeURIComponent(approvalId)}`);
}

// ---------------------------------------------------------------------------
// Phase 14 — memory and projects.
//
// What JARVIS remembers about the signed-in user, as its owner manages it. The
// server returns no vector, no raw metadata and no message, conversation or
// trace id — there is nothing here to hide client-side.
//
// FORGETTING AND CORRECTING ARE REQUESTS. Each returns a pending action and
// the conversation it waits in; nothing changes until that action is
// confirmed with the existing `confirmPendingAction`, which is the same
// confirmation — and the same execution path — a chat "yes" uses. There is no
// call in this file that deletes or edits a memory directly, because the API
// has no such endpoint.
// ---------------------------------------------------------------------------

export type MemoryConfidenceLevel = "HIGH" | "MEDIUM" | "LOW";

export interface MemoryItem {
  id: string;
  type: string;
  content: string;
  summary?: string;
  createdAt: string;
  updatedAt: string;
  /** Present when the memory expires; absent for one that never does. */
  expiresAt?: string;
  expired: boolean;
  /** Derived from how often, and in how many conversations, the user said it. */
  confidence: number;
  confidenceLevel: MemoryConfidenceLevel;
  /** `null` for a personal memory. */
  projectId: string | null;
  projectName?: string;
  /** Learned before sources were recorded. */
  legacy: boolean;
  provenance: {
    source: "USER" | "LEGACY";
    statements: number;
    conversations: number;
    firstStatedAt?: string;
    lastStatedAt?: string;
    revisions: number;
  };
}

export interface MemoryPage {
  memories: MemoryItem[];
  total: number;
  hasMore: boolean;
  limit: number;
  offset: number;
}

export interface MemoryStatus {
  learningPaused: boolean;
  /**
   * Audit F1 — false when the stored controls are corrupt: nothing is learned
   * and nothing is recalled until the user pauses or resumes learning.
   */
  controlsReadable: boolean;
  vetoedSources: number;
  active: number;
  expired: number;
  retention: { days: number; purgeGraceDays: number };
  correctionAvailable: boolean;
}

/** A change that is waiting for the user to confirm it. */
export interface MemoryRequest {
  pendingAction: { id: string; toolId: string; action: string; expiresAt: string } & Record<string, unknown>;
  conversationId: string;
  /** What will happen, in words, exactly as the chat would say it. */
  summary: string;
}

export interface ProjectItem {
  id: string;
  name: string;
  description: string | null;
  createdAt: string;
  updatedAt: string;
}

export async function listMemories(
  options: { limit?: number; offset?: number; project?: string; q?: string; includeExpired?: boolean } = {}
): Promise<ApiResponse<MemoryPage>> {
  const qs = new URLSearchParams();
  if (options.limit !== undefined) qs.set("limit", String(options.limit));
  if (options.offset) qs.set("offset", String(options.offset));
  if (options.project && options.project !== "all") qs.set("project", options.project);
  if (options.q?.trim()) qs.set("q", options.q.trim());
  if (options.includeExpired) qs.set("includeExpired", "true");
  const query = qs.toString();
  return request(`/memories${query ? `?${query}` : ""}`);
}

export async function getMemoryStatus(): Promise<ApiResponse<MemoryStatus>> {
  return request("/memories/status");
}

export async function setMemoryLearning(action: "pause" | "resume"): Promise<ApiResponse<MemoryStatus>> {
  return request(`/memories/learning/${action}`, { method: "POST" });
}

/** Asks for a memory to be forgotten. Nothing is deleted until the returned action is confirmed. */
export async function requestMemoryForget(id: string): Promise<ApiResponse<MemoryRequest>> {
  return request(`/memories/${encodeURIComponent(id)}/forget`, { method: "POST" });
}

/** Asks for a memory to be changed to `statement`. Nothing changes until the returned action is confirmed. */
export async function requestMemoryCorrection(id: string, statement: string): Promise<ApiResponse<MemoryRequest>> {
  return request(`/memories/${encodeURIComponent(id)}/correction`, {
    method: "POST",
    body: JSON.stringify({ statement }),
  });
}

export async function listProjects(): Promise<ApiResponse<{ projects: ProjectItem[] }>> {
  return request("/projects");
}

export async function createProject(name: string, description?: string): Promise<ApiResponse<{ project: ProjectItem }>> {
  return request("/projects", {
    method: "POST",
    body: JSON.stringify({ name, ...(description?.trim() ? { description: description.trim() } : {}) }),
  });
}

// ---------------------------------------------------------------------------
// Phase 15 — the marketing workspace.
//
// Campaigns, the content calendar, page research, reports, recommendations and
// publishing. Every call here reaches an endpoint that runs ONE tool through
// the server's executor — the same tool a sentence in chat reaches — so this
// file carries no rule of its own.
//
// THREE THINGS THE TYPES SAY ON PURPOSE.
//
//   A publish is never a boolean you infer. The reply carries `published`, and
//   it is true in exactly one case: the post was read back from the Page.
//   "Sent, outcome not known" is its own answer, not a failure to retry.
//
//   Publishing is two calls with a person between them. `requestMarketingPublish`
//   asks, and returns the exact text and place an approval is bound to. The
//   approval is decided with the existing `approveApproval` / `rejectApproval`.
//   Only then does `executeMarketingPublish` post.
//
//   Nothing here sends the text of a post. What is published is read from the
//   saved item on the server; this client can name an item, a target and an
//   approval, and nothing else.
// ---------------------------------------------------------------------------

export interface MarketingStatus {
  /** Whether this server reads public pages at all, and if not, what would change that. */
  research: { available: boolean; reason: string | null };
  publishing: { available: boolean; channels: MarketingChannel[]; reason: string | null };
  adAccount: { available: boolean };
  /** What the signed-in user's role could run. A hint for the screen; the server still decides. */
  caller: { canEdit: boolean; canResearch: boolean; canPublish: boolean; canResolve: boolean };
}

export interface MarketingCalendar {
  /** Present when one item was asked for by id. */
  item?: ContentItemView | null;
  from: string;
  to: string;
  days: Array<{ date: string; items: ContentItemView[] }>;
  unscheduled: ContentItemView[];
  total: number;
  truncated: boolean;
}

/** The approval a publish is waiting on, with exactly what it would post and where. */
export interface MarketingPublishAsk {
  status: "APPROVAL_REQUIRED";
  published: false;
  /** REQUESTED: just asked. WAITING: already asked. EXPIRED: the earlier one ran out of time. */
  ask: "REQUESTED" | "WAITING" | "EXPIRED";
  approvalId: string;
  expiresAt: string;
  params: PublishParams;
  summary: ApprovalSummaryInfo;
}

export interface MarketingPublishDone {
  status: "PUBLISHED";
  published: true;
  message: string;
  /** True when an earlier attempt had already posted it and nothing new was sent. */
  alreadyPublished: boolean;
  item: ContentItemView | null;
}

export type MarketingPublishReply = MarketingPublishAsk | MarketingPublishDone;

/**
 * Why a publish did not happen, as the server's error carries it.
 *
 * `code` is one of NOT_READY, DECLINED, NOT_FOUND, FORBIDDEN, UNAVAILABLE,
 * RATE_LIMITED, FAILED or UNCONFIRMED. UNCONFIRMED means a post was sent — by
 * this request or an earlier one — and its outcome is not known: the item is
 * not marked published, and nothing more is sent for it until a person settles
 * it. `sentNothing` is true when this request only looked for the earlier
 * post.
 */
export interface MarketingPublishError extends ApiError {
  published?: false;
  reason?: string;
  sentNothing?: boolean;
  /** With NOT_READY from a request: the check, including the places it could go. */
  preparation?: PublishPreparation | null;
}

function marketingQuery(params: Record<string, string | number | boolean | null | undefined>): string {
  const qs = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === "" || value === false) continue;
    qs.set(key, String(value));
  }
  const query = qs.toString();
  return query ? `?${query}` : "";
}

const marketingId = (id: string) => encodeURIComponent(id);

export async function getMarketingStatus(): Promise<ApiResponse<MarketingStatus>> {
  return request("/marketing/status");
}

// --- campaign workspaces ----------------------------------------------------

export async function listMarketingCampaigns(
  options: { projectId?: string | null; includeArchived?: boolean } = {}
): Promise<ApiResponse<{ campaigns: MarketingCampaignView[]; count: number; inOtherProjects?: number }>> {
  return request(`/marketing/campaigns${marketingQuery({ projectId: options.projectId, includeArchived: options.includeArchived })}`);
}

export async function createMarketingCampaign(
  input: { name: string; objective?: string; brief?: string; channels?: MarketingChannel[]; startDate?: string; endDate?: string },
  projectId?: string | null
): Promise<ApiResponse<{ campaign: MarketingCampaignView }>> {
  return request(`/marketing/campaigns${marketingQuery({ projectId })}`, { method: "POST", body: JSON.stringify(input) });
}

export async function getMarketingCampaign(id: string, projectId?: string | null): Promise<ApiResponse<CampaignWorkspaceView>> {
  return request(`/marketing/campaigns/${marketingId(id)}${marketingQuery({ projectId })}`);
}

export async function updateMarketingCampaign(
  id: string,
  patch: Partial<{
    name: string;
    objective: string | null;
    brief: string | null;
    status: string;
    channels: MarketingChannel[];
    startDate: string | null;
    endDate: string | null;
    metaCampaignIds: string[];
  }>
): Promise<ApiResponse<{ campaign: MarketingCampaignView }>> {
  return request(`/marketing/campaigns/${marketingId(id)}`, { method: "PATCH", body: JSON.stringify(patch) });
}

// --- content and the calendar ----------------------------------------------

export async function getMarketingCalendar(
  options: { from?: string; to?: string; campaign?: string; status?: string; channel?: string; projectId?: string | null; limit?: number } = {}
): Promise<ApiResponse<MarketingCalendar>> {
  return request(`/marketing/content${marketingQuery(options)}`);
}

export interface MarketingContentDraft {
  title: string;
  channel: MarketingChannel;
  body?: string;
  link?: string;
  notes?: string;
  scheduledDate?: string;
  scheduledTime?: string;
}

/** Saves drafts to the calendar. It publishes nothing. */
export async function planMarketingContent(
  input: { campaign?: string; items: MarketingContentDraft[] },
  projectId?: string | null
): Promise<ApiResponse<{ campaign: { id: string; name: string } | null; saved: number; items: ContentItemView[] }>> {
  return request(`/marketing/content${marketingQuery({ projectId })}`, { method: "POST", body: JSON.stringify(input) });
}

export async function getMarketingContent(id: string): Promise<ApiResponse<MarketingCalendar>> {
  return request(`/marketing/content/${marketingId(id)}`);
}

/**
 * Edits a draft, moves it on the calendar, or marks it ready.
 *
 * It cannot mark an item published: the server refuses that status here, and
 * a publication is only ever recorded by a verified publish or by
 * `markMarketingContentPublished`.
 */
export async function updateMarketingContent(
  id: string,
  patch: Partial<{
    title: string;
    channel: MarketingChannel;
    body: string;
    link: string | null;
    notes: string | null;
    scheduledDate: string | null;
    scheduledTime: string | null;
    status: "IDEA" | "DRAFT" | "READY" | "ARCHIVED";
  }>
): Promise<ApiResponse<{ item: ContentItemView }>> {
  return request(`/marketing/content/${marketingId(id)}`, { method: "PATCH", body: JSON.stringify(patch) });
}

/** Records that the USER posted this themselves. JARVIS did not publish it and has not checked. */
export async function markMarketingContentPublished(
  id: string,
  input: { url?: string; publishedOn?: string } = {}
): Promise<ApiResponse<{ item: ContentItemView; note: string }>> {
  return request(`/marketing/content/${marketingId(id)}/mark-published`, { method: "POST", body: JSON.stringify(input) });
}

// --- publishing -------------------------------------------------------------

/** Whether an item can be published, where, and with exactly what. A read. */
export async function checkMarketingPublish(id: string, targetId?: string): Promise<ApiResponse<PublishPreparation>> {
  return request(`/marketing/content/${marketingId(id)}/publish${marketingQuery({ targetId })}`);
}

/** Asks to publish. Posts nothing: it returns the approval to decide. */
export async function requestMarketingPublish(id: string, targetId?: string): Promise<ApiResponse<MarketingPublishReply>> {
  return request(`/marketing/content/${marketingId(id)}/publish`, {
    method: "POST",
    body: JSON.stringify(targetId ? { targetId } : {}),
  });
}

/** Publishes, for an approval the user has approved. */
export async function executeMarketingPublish(id: string, approvalId: string): Promise<ApiResponse<MarketingPublishReply>> {
  return request(`/marketing/content/${marketingId(id)}/publish`, { method: "POST", body: JSON.stringify({ approvalId }) });
}

/**
 * The user's decision that a publish whose outcome is not known did NOT happen.
 *
 * It posts nothing. The server looks for the post once more: if it is on the
 * Page it is recorded as published instead (`FOUND_PUBLISHED`); only if it is
 * not there is the attempt cleared (`CLEARED`), after which the item can be
 * edited and published again.
 */
export async function resolveUnconfirmedPublish(id: string): Promise<ApiResponse<PublishResolution>> {
  return request(`/marketing/content/${marketingId(id)}/publish/resolve`, {
    method: "POST",
    body: JSON.stringify({ decision: "NOT_PUBLISHED" }),
  });
}

// --- research ---------------------------------------------------------------

export async function listMarketingResearch(
  options: { kind?: "SEO_AUDIT" | "COMPETITOR_SNAPSHOT"; campaign?: string; projectId?: string | null } = {}
): Promise<ApiResponse<{ research: MarketingResearchSummary[]; count: number }>> {
  return request(`/marketing/research${marketingQuery(options)}`);
}

export async function getMarketingResearch(id: string): Promise<ApiResponse<{ research: MarketingResearchView; notice: string }>> {
  return request(`/marketing/research/${marketingId(id)}`);
}

export async function runSeoAudit(
  input: { url: string; campaign?: string },
  projectId?: string | null
): Promise<ApiResponse<{ research: MarketingResearchView; notice: string }>> {
  return request(`/marketing/research/seo-audit${marketingQuery({ projectId })}`, { method: "POST", body: JSON.stringify(input) });
}

export async function runCompetitorAnalysis(
  input: { competitorUrl: string; ownUrl?: string; campaign?: string },
  projectId?: string | null
): Promise<ApiResponse<{ research: MarketingResearchView; notice: string }>> {
  return request(`/marketing/research/competitor${marketingQuery({ projectId })}`, { method: "POST", body: JSON.stringify(input) });
}

// --- reports and recommendations -------------------------------------------

export async function listMarketingReports(
  options: { campaign?: string; projectId?: string | null } = {}
): Promise<ApiResponse<{ reports: MarketingReportSummary[]; count: number }>> {
  return request(`/marketing/reports${marketingQuery(options)}`);
}

export async function generateMarketingReport(
  input: { kind?: "PERFORMANCE" | "CLIENT"; campaign?: string; from?: string; to?: string; title?: string; compare?: boolean },
  projectId?: string | null
): Promise<ApiResponse<{ report: MarketingReportView; note: string }>> {
  return request(`/marketing/reports${marketingQuery({ projectId })}`, { method: "POST", body: JSON.stringify(input) });
}

export async function getMarketingReport(id: string): Promise<ApiResponse<{ report: MarketingReportView }>> {
  return request(`/marketing/reports/${marketingId(id)}`);
}

export async function getMarketingRecommendations(
  options: { campaign?: string; projectId?: string | null } = {}
): Promise<ApiResponse<MarketingRecommendationSet & { count: number }>> {
  return request(`/marketing/recommendations${marketingQuery(options)}`);
}

/**
 * Downloads a saved report as a file.
 *
 * Not a link: the export needs the caller's access token, which lives in
 * memory and is never put in a URL. The file is fetched with the token and
 * handed to the caller as a blob; it is never rendered in this page.
 */
export async function downloadMarketingReport(
  id: string,
  format: "html" | "md"
): Promise<{ ok: true; blob: Blob; fileName: string } | { ok: false; message: string }> {
  const attempt = () =>
    fetch(`${API_BASE}/marketing/reports/${marketingId(id)}/export?format=${format}`, {
      headers: { "X-Auth-Mode": "cookie", ...(_accessToken ? { Authorization: `Bearer ${_accessToken}` } : {}) },
      credentials: "include",
    });
  try {
    let res = await attempt();
    // The access token expires every few minutes; one refresh, as `request` does.
    if (res.status === 401 && (await refreshTokens())) res = await attempt();
    if (!res.ok) {
      const body = (await res.json().catch(() => null)) as ApiResponse | null;
      return { ok: false, message: body?.error?.message ?? "The report could not be downloaded." };
    }
    const named = /filename="([A-Za-z0-9._-]+)"/.exec(res.headers.get("content-disposition") ?? "");
    return { ok: true, blob: await res.blob(), fileName: named?.[1] ?? `report.${format}` };
  } catch {
    return { ok: false, message: "The report could not be downloaded." };
  }
}

// ---------------------------------------------------------------------------
// Phase 19.6 — Computer Control: the Windows desktop agent.
//
// Every call is the signed-in person's; the server decides who may pair,
// confirm, revoke and command, and which Organization a device belongs to.
// When the server has desktop control switched off, these routes do not exist
// and every call answers 404 — the page says so.
// ---------------------------------------------------------------------------

export interface DesktopDevice {
  id: string;
  displayName: string;
  userLabel: string;
  organizationLabel: string;
  status: "pending" | "active" | "revoked";
  agentVersion: string;
  windowsBuild: number;
  /** The first 96 bits of the device key's fingerprint, as shown on the computer. */
  fingerprint: string;
  createdAt: string;
  confirmedAt: string | null;
  lastSeenAt: string | null;
  mine: boolean;
  canRevoke: boolean;
  grant: { scope: string[]; durationMinutes: number; expiresAt: string } | null;
}

/** An Organization the signed-in person may pair a computer with. */
export interface DesktopOrganization {
  id: string;
  name: string;
}

export interface DesktopPairingCode {
  code: string;
  expiresAt: string;
  organizationId: string;
  /** The server key the computer pins at pairing; it shows the same id. */
  serverKeyId: string;
}

export type DesktopCommandAction = "desktop.input.click" | "desktop.input.key" | "desktop.input.type" | "desktop.app.launch";

export type DesktopCommandInput =
  | { action: "desktop.input.click"; x: number; y: number; button?: "left" | "right" | "middle" }
  | { action: "desktop.input.key"; key: string }
  | { action: "desktop.input.type"; text: string }
  | { action: "desktop.app.launch"; app: string };

export interface DesktopCommandRequestResult {
  approvalId: string;
  action: DesktopCommandAction;
  summary: string;
  detailLines: Array<{ label: string; value: string }>;
  requiresHello: boolean;
  expiresAt: string;
}

export interface DesktopCommand {
  id: string;
  action: string;
  status: "issued" | "delivered" | "succeeded" | "not_executed" | "unknown" | "expired";
  requiresHello: boolean;
  issuedAt: string;
  expiresAt: string;
  completedAt: string | null;
  resultCode: string | null;
}

const desktopPost = <T>(path: string, body: unknown = {}) =>
  request<T>(`/desktop${path}`, { method: "POST", body: JSON.stringify(body) });

export function listDesktopOrganizations(): Promise<ApiResponse<DesktopOrganization[]>> {
  return request("/desktop/organizations");
}

export function createDesktopPairingCode(organizationId: string): Promise<ApiResponse<DesktopPairingCode>> {
  return desktopPost("/pairings", { organizationId });
}

export function listDesktopDevices(): Promise<ApiResponse<DesktopDevice[]>> {
  return request("/desktop/devices");
}

export function confirmDesktopDevice(deviceId: string, fingerprint: string): Promise<ApiResponse<DesktopDevice>> {
  return desktopPost(`/devices/${encodeURIComponent(deviceId)}/confirm`, { fingerprint });
}

export function revokeDesktopDevice(deviceId: string): Promise<ApiResponse<null>> {
  return desktopPost(`/devices/${encodeURIComponent(deviceId)}/revoke`);
}

export function endDesktopSession(deviceId: string): Promise<ApiResponse<null>> {
  return desktopPost(`/devices/${encodeURIComponent(deviceId)}/session/end`);
}

export function requestDesktopCommand(deviceId: string, input: DesktopCommandInput): Promise<ApiResponse<DesktopCommandRequestResult>> {
  return desktopPost(`/devices/${encodeURIComponent(deviceId)}/commands`, input);
}

export function confirmDesktopCommand(deviceId: string, approvalId: string): Promise<ApiResponse<DesktopCommand>> {
  return desktopPost(`/devices/${encodeURIComponent(deviceId)}/approvals/${encodeURIComponent(approvalId)}/confirm`);
}

export function listDesktopCommands(deviceId: string): Promise<ApiResponse<DesktopCommand[]>> {
  return request(`/desktop/devices/${encodeURIComponent(deviceId)}/commands`);
}

// ---------------------------------------------------------------------------
// Proposals — the client-proposal builder. The builder itself is a static page
// (public/proposal-builder) shown in an iframe; it receives the API base and
// the current access token from the Proposals page by postMessage.
// ---------------------------------------------------------------------------

export interface ProposalSummary {
  id: string;
  reference: string;
  clientName: string;
  createdAt: string;
  total: string;
}

export interface ProposalDetail extends ProposalSummary {
  brand: string;
  months: number;
  monthly: string | null;
  oneTime: string | null;
  yearly: string | null;
  services: { id: string; name: string; amount: string }[];
  billedAtActuals: string[];
  builderState: Record<string, unknown>;
}

/** The API base the builder iframe calls. Never a secret. */
export function proposalsApiBase(): string {
  return API_BASE;
}

export function listProposals(): Promise<ApiResponse<{ proposals: ProposalSummary[] }>> {
  return request("/proposals");
}

export function getProposal(id: string): Promise<ApiResponse<{ proposal: ProposalDetail }>> {
  return request(`/proposals/${encodeURIComponent(id)}`);
}

// The user's own AI key (the Setup page). The key is sent once and never read back.
export interface AIKeyStatus {
  configured: boolean;
  provider: "nvidia" | "openai" | null;
  model: string | null;
  serverProvider: boolean;
}

export async function getAIKeyStatus(): Promise<ApiResponse<AIKeyStatus>> {
  return request("/ai-key");
}

export async function saveAIKey(input: {
  provider: "nvidia" | "openai";
  apiKey: string;
  model?: string;
}): Promise<ApiResponse<AIKeyStatus>> {
  return request("/ai-key", { method: "PUT", body: JSON.stringify(input) });
}

export async function removeAIKey(): Promise<ApiResponse<AIKeyStatus>> {
  return request("/ai-key", { method: "DELETE" });
}
