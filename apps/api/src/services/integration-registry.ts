// ---------------------------------------------------------------------------
// The Integration Control Center's server-side model.
//
// This is a FACADE, not a new integration layer. Every fact it reports comes
// from a service that already exists — the credentials router's encrypted
// store, the Google OAuth connection repository, the WhatsApp and n8n
// environment configs, the Maps usage guard. Nothing here stores a credential,
// performs a write, or reaches an external system except through a provider
// that was already built for that purpose.
//
// FOUR RULES IT ENFORCES:
//
// 1. HEALTH IS NOT "CREDENTIALS EXIST". A stored token that the provider
//    rejects is DEGRADED, never CONNECTED. `CONNECTED` is only ever returned
//    after a real call succeeded, and the timestamp of that call travels with
//    it — see `runCheck` and the cache below.
//
// 2. AN UNVERIFIED INTEGRATION SAYS SO. The list endpoint does NOT call five
//    external APIs on every page load; it reports what is configured plus the
//    last verified result. With no verification on record the health is
//    `UNVERIFIED`, which the UI renders as "Not checked" — never as connected.
//
// 3. CAPABILITIES ARE REAL. Each capability listed here maps to a tool or route
//    that exists in this repository. Writes are marked `requiresApproval`,
//    because the card must not imply that connecting an integration grants
//    execution — connecting is configuration; executing goes through
//    ToolExecutor, the permission check and the approval boundary.
//
// 4. NO SECRET IS EVER IN THE SHAPE. There is no field on `IntegrationView`
//    that could hold a key, a token or a webhook secret. The type itself is the
//    control; a future edit cannot leak one without adding a field on purpose.
// ---------------------------------------------------------------------------

import {
  mcpFailure,
  type IntegrationHealthSnapshot,
  type IntegrationVerification,
  type IntegrationVerificationBasis,
  type IntegrationVerificationOutcome,
  type McpConnectResult,
  type McpDriftKind,
  type McpFailureCode,
} from "@jarvis/core";
import { createMetaGraphProvider } from "@jarvis/meta-graph";
import { createWhatsAppConfig, isWhatsAppConfigured } from "@jarvis/whatsapp";
import { createN8nConfigFromEnv, createN8nProvider, inspectN8nConfig, type N8nConfig } from "@jarvis/n8n";
import {
  checkOmniRouteConnection,
  createOmniRouteConfig,
  isOmniRouteConfigured,
  omniRouteModelsUrl,
  type OmniRouteConfig,
} from "@jarvis/omniroute";
import {
  createGoogleMapsConfig,
  describeGoogleMapsStatus,
  isGoogleMapsBrowserConfigured,
  isGoogleMapsServerConfigured,
} from "@jarvis/config";
import { checkOpenAIConnection } from "@jarvis/ai-openai";
import { checkElevenLabsConnection } from "@jarvis/ai-elevenlabs";
import { checkTelegramBot, createTelegramConfig, isTelegramConfigured } from "@jarvis/telegram";
import { geocode } from "./providers/geo-provider.js";
import { checkUpstoxToken, upstoxTokenFrom } from "./providers/ipo-provider.js";
import { getMapsUsageGuard } from "./maps-usage-guard.js";

// ---------------------------------------------------------------------------
// Model
// ---------------------------------------------------------------------------

export type IntegrationHealth =
  /** A real call to the provider succeeded. */
  | "CONNECTED"
  /** Configured and reachable, but not fully working — e.g. an expired token. */
  | "DEGRADED"
  /** Everything is configured; nothing has been verified yet. */
  | "UNVERIFIED"
  /** Configured, but the last verification failed. */
  | "ERROR"
  /**
   * The provider REJECTED the stored authorization — a revoked grant, a refresh
   * token Google will no longer honour. Distinct from ERROR because the remedy
   * is different and only the user can apply it: no amount of retrying fixes a
   * grant that no longer exists, so the UI must offer re-consent rather than a
   * Test button.
   */
  | "NEEDS_REAUTH"
  /** Nothing is configured for this integration. */
  | "NOT_CONNECTED"
  /** Partially configured — some required settings are missing. */
  | "CONFIG_REQUIRED"
  /** Switched off for this deployment. */
  | "DISABLED";

export type IntegrationCategory =
  | "google"
  | "maps"
  | "communication"
  | "automation"
  | "advertising"
  | "ai"
  | "data";

export interface IntegrationCapability {
  id: string;
  label: string;
  /** Whether this deployment can actually do it right now. */
  available: boolean;
  /**
   * True for anything that changes state outside JARVIS.
   *
   * Rendered as a badge, so a connected card cannot be read as "this dashboard
   * can now send messages". It cannot: outbound actions run through
   * ToolExecutor and stop at the approval boundary.
   */
  requiresApproval?: boolean;
}

export interface IntegrationUsage {
  used: number;
  limit: number;
  percentUsed: number;
  level: string;
  blocked: boolean;
}

/**
 * What the browser receives.
 *
 * Deliberately has no field that could carry a credential. Identifiers that ARE
 * safe to show (an account email the user themselves authorised, a phone number
 * id) live under `account`, which holds display strings only.
 */
export interface IntegrationView {
  id: string;
  name: string;
  subtitle: string;
  category: IntegrationCategory;
  health: IntegrationHealth;
  /** Plain English. Actionable. Never contains provider credential material. */
  detail: string;
  capabilities: IntegrationCapability[];
  account: { label: string; detail?: string } | null;
  usage: IntegrationUsage | null;
  lastCheckedAt: string | null;
  lastError: string | null;
  /** What the last check actually reached. Absent when nothing was checked recently. */
  verification?: IntegrationVerification | null;
  /** Where the running system reads this integration's configuration from. */
  effectiveSource: string;
  actions: {
    testable: boolean;
    /** Existing endpoints. The Control Center drives them; it does not duplicate them. */
    connectUrl?: string;
    configureUrl?: string;
    disconnectUrl?: string;
  };
}

export interface CheckResult {
  health: IntegrationHealth;
  detail: string;
  checkedAt: string;
  /**
   * What the check reached: the provider, or only the stored connection. Filled
   * in by runCheck when a check does not say, so every remembered verdict
   * carries one.
   */
  basis?: IntegrationVerificationBasis;
  outcome?: IntegrationVerificationOutcome;
}

// ---------------------------------------------------------------------------
// Last-check cache
//
// In memory and per user. Deliberately NOT a table: a health check is an
// observation with a few minutes of usefulness, and persisting it would create
// a second source of truth that outlives the thing it describes. Losing it on
// restart is correct — after a restart nothing has been verified.
// ---------------------------------------------------------------------------

interface CheckRecord {
  health: IntegrationHealth;
  detail: string;
  checkedAt: number;
  basis: IntegrationVerificationBasis;
  outcome: IntegrationVerificationOutcome;
  /**
   * WHOSE authority and WHICH configuration the verdict was observed under, for
   * an integration whose connection belongs to an Organization (n8n). Null for
   * a verdict with no such context. A verdict is only ever shown again under
   * the same authority: see `recallCheck`.
   */
  authority: string | null;
}

const CHECK_TTL_MS = 10 * 60 * 1000;
const MAX_CHECK_ENTRIES = 5000;

const checks = new Map<string, CheckRecord>();

const checkKey = (userId: string, integration: string) => `${userId}:${integration}`;

function rememberCheck(userId: string, integration: string, result: CheckResult, authority: string | null = null): void {
  if (checks.size >= MAX_CHECK_ENTRIES) {
    const oldest = checks.keys().next().value;
    if (oldest !== undefined) checks.delete(oldest);
  }
  checks.set(checkKey(userId, integration), {
    health: result.health,
    detail: result.detail,
    checkedAt: Date.parse(result.checkedAt),
    basis: result.basis ?? "provider",
    outcome: result.outcome ?? outcomeOfHealth(result.health),
    authority,
  });
}

/** What a health verdict means as a classified outcome, when the check did not say. */
function outcomeOfHealth(health: IntegrationHealth): IntegrationVerificationOutcome {
  switch (health) {
    case "CONNECTED":
    case "DEGRADED":
      return "verified";
    case "NEEDS_REAUTH":
      return "reauthorization_required";
    case "CONFIG_REQUIRED":
      return "not_configured";
    case "NOT_CONNECTED":
    case "DISABLED":
      return "not_connected";
    default:
      return "failed";
  }
}

/**
 * The cached verdict for this user and integration, or null.
 *
 * `authority` is what the CALLER holds right now, read afresh by the caller:
 * for a connection an Organization owns, the Organization that owns it at this
 * moment plus the configuration in force. A verdict observed under a different
 * authority — the connection was reassigned to another Organization, or the
 * server's n8n configuration changed — is DROPPED, not shown and not kept: the
 * evidence was about something that is no longer the case, and the integration
 * reads as not yet verified until it is tested again. `undefined` means this
 * integration's verdicts carry no authority and nothing is compared.
 */
function recallCheck(userId: string, integration: string, authority?: string | null): CheckRecord | null {
  const hit = checks.get(checkKey(userId, integration));
  if (!hit) return null;
  if (Date.now() - hit.checkedAt >= CHECK_TTL_MS) {
    checks.delete(checkKey(userId, integration));
    return null;
  }
  if (authority !== undefined && hit.authority !== authority) {
    checks.delete(checkKey(userId, integration));
    return null;
  }
  return hit;
}

/**
 * What an n8n verdict is only valid under: the Organization that owns the
 * connection (null when none is established for this caller) and the n8n
 * configuration in force. Carries no value of any variable — the base URL's
 * ORIGIN is operator configuration the page already shows, and nothing secret.
 */
function n8nAuthority(owner: string | null | undefined): string {
  const inspection = inspectN8nConfig();
  const origin = inspection.state === "VALID" ? (readN8nBaseUrl() ?? "") : "";
  return `${owner ?? "-"}|${inspection.state}|${origin}`;
}

/** Drops a user's cached verdict — called after connect, configure or disconnect. */
export function invalidateChecks(userId: string, integration?: string): void {
  if (integration) {
    checks.delete(checkKey(userId, integration));
    return;
  }
  for (const key of [...checks.keys()]) {
    if (key.startsWith(`${userId}:`)) checks.delete(key);
  }
}

/** Test seam. */
export function __resetIntegrationChecks(): void {
  checks.clear();
}

// ---------------------------------------------------------------------------
// Dependencies
// ---------------------------------------------------------------------------

export interface IntegrationDeps {
  /**
   * For an integration whose connection belongs to an Organization: the owner
   * the CALLER'S standing was just read against, by integration id. A cached
   * health verdict is shown only under the owner it was observed under.
   */
  authority?: Partial<Record<string, string | null>>;
  /** Reads the user's Google OAuth connection. Null when the route is unmounted. */
  googleConnections: {
    findByUser(userId: string): Promise<{
      googleAccountEmail: string;
      scopes: string[];
      connectedAt: Date;
      expiresAt: Date;
      /** Set once the grant is gone at Google's end. A retry cannot clear it. */
      revokedAt?: Date | null;
    } | null>;
  } | null;
  /** Decrypted Meta credentials for one user, or null. Supplied by the route. */
  readMetaCredentials(
    userId: string
  ): Promise<{ accessToken?: string; adAccountId?: string } | null>;
  /** Whether the Google OAuth routes are mounted at all. */
  googleOAuthMounted: boolean;
  /**
   * Phase 2A: the provider-backed Google health check (checkGoogleHealth,
   * through the cached, single-flight IntegrationHealthService). Absent: the
   * test reads the stored connection only, and says so.
   */
  googleHealth?: { check(userId: string): Promise<IntegrationHealthSnapshot> };
  /** S8.5 — MCP as the container built it. Absent: reported as switched off. */
  mcp?: McpIntegrationRuntime;
  /**
   * Phase 17 — whether the deployment's Meta credential (META_ACCESS_TOKEN
   * with META_AD_ACCOUNT_ID) may be described or tested for this caller. The
   * command service passes false for anyone outside the Organization that owns
   * it, so they are shown — and tested — exactly as on a deployment without it.
   * Absent: true.
   */
  allowSharedMeta?: boolean;
}

/**
 * S8.5 — what the MCP health check may touch: the deployment switch, and the
 * managed connection of every registered server — the same objects tool calls
 * use, read late because the tools register after this layer is built. A
 * server offers its reviewed id and S8.2's own verification; never a client,
 * a transport, a listing or the manifest.
 */
export interface McpIntegrationRuntime {
  enabled(): boolean;
  servers(): readonly { readonly serverId: string; verify(): Promise<McpConnectResult> }[];
}

// ---------------------------------------------------------------------------
// Per-integration description
// ---------------------------------------------------------------------------

/**
 * Combines a configuration state with a remembered verification.
 *
 * The ordering is the honesty rule: a failed or stale check can only make the
 * reported health WORSE than the configuration suggests, never better. Nothing
 * in this function can turn an unverified integration into "CONNECTED".
 */
function withCheck(
  base: { health: IntegrationHealth; detail: string },
  remembered: CheckRecord | null
): Pick<IntegrationView, "health" | "detail" | "lastCheckedAt" | "lastError" | "verification"> {
  // Not configured beats everything: a check from before the credentials were
  // removed must not keep claiming success.
  if (base.health === "NOT_CONNECTED" || base.health === "CONFIG_REQUIRED" || base.health === "DISABLED") {
    return { ...base, lastCheckedAt: null, lastError: null, verification: null };
  }

  if (!remembered) {
    return {
      health: "UNVERIFIED",
      detail: base.detail,
      lastCheckedAt: null,
      lastError: null,
      verification: null,
    };
  }

  return {
    health: remembered.health,
    detail: remembered.detail,
    lastCheckedAt: new Date(remembered.checkedAt).toISOString(),
    lastError:
      remembered.health === "ERROR" || remembered.health === "DEGRADED"
        ? remembered.detail
        : null,
    verification: {
      basis: remembered.basis,
      outcome: remembered.outcome,
      checkedAt: new Date(remembered.checkedAt).toISOString(),
    },
  };
}

async function describeGoogle(userId: string, deps: IntegrationDeps): Promise<IntegrationView> {
  // The OAuth connection in this repository is Google ADS, read-only. It is
  // NOT Gmail, Calendar or Drive — none of those exist here, and listing them
  // would be exactly the fabricated capability this page must not show.
  //
  // `available` means "usable right now", not "this build supports it". Ticking
  // all three on a card that says NOT CONNECTED reads as though the user
  // already has them; unticked, the same list correctly reads as what
  // connecting would enable.
  const capabilitiesFor = (connected: boolean): IntegrationCapability[] => [
    { id: "google.accounts", label: "Ads accounts", available: connected },
    { id: "google.campaigns", label: "Campaigns", available: connected },
    { id: "google.insights", label: "Insights", available: connected },
  ];

  if (!deps.googleOAuthMounted || !deps.googleConnections) {
    return {
      id: "google",
      name: "Google Ads",
      subtitle: "Read-only Ads access, connected by consent",
      category: "google",
      ...withCheck(
        {
          health: "DISABLED",
          detail:
            "No Google OAuth client is configured on the server, so this connection cannot be established.",
        },
        null
      ),
      capabilities: capabilitiesFor(false),
      account: null,
      usage: null,
      effectiveSource: "server environment",
      actions: { testable: false },
    };
  }

  const connection = await deps.googleConnections.findByUser(userId);
  const base = connection
    ? { health: "UNVERIFIED" as const, detail: "Connected by consent. Test to verify the token." }
    : {
        health: "NOT_CONNECTED" as const,
        detail: "Connect through Google to authorize read-only Ads access.",
      };

  return {
    id: "google",
    name: "Google Ads",
    subtitle: "Read-only Ads access, connected by consent",
    category: "google",
    ...withCheck(base, connection ? recallCheck(userId, "google") : null),
    capabilities: capabilitiesFor(connection !== null),
    account: connection
      ? {
          // The user's own account, which they saw on the consent screen.
          // No token, no scope secret, no client id.
          label: connection.googleAccountEmail,
          detail: `${connection.scopes.length} scope(s) · connected ${connection.connectedAt.toISOString().slice(0, 10)}`,
        }
      : null,
    usage: null,
    effectiveSource: "oauth",
    actions: {
      testable: connection !== null,
      connectUrl: "/google/connect",
      // Only when there IS something to disconnect. A Disconnect button on a
      // card that says NOT CONNECTED is an action with nothing to act on.
      ...(connection ? { disconnectUrl: "/google/disconnect" } : {}),
    },
  };
}

function describeGoogleMapsIntegration(userId: string, usage: IntegrationUsage | null): IntegrationView {
  const browser = isGoogleMapsBrowserConfigured();
  const server = isGoogleMapsServerConfigured();
  const status = describeGoogleMapsStatus();

  const capabilities: IntegrationCapability[] = [
    { id: "maps.js", label: "Maps JavaScript API", available: browser },
    { id: "maps.places", label: "Places API (New)", available: server },
    { id: "maps.routes", label: "Routes API", available: server },
    { id: "maps.geocoding", label: "Geocoding API", available: server },
  ];

  // Three states, because the two keys do different jobs and either can stand
  // alone. Reporting a browser-key-only deployment as simply "connected" would
  // hide that every distance on screen came from OpenStreetMap.
  const base =
    browser && server
      ? { health: "UNVERIFIED" as const, detail: "Both keys configured. Test to verify them against Google." }
      : browser || server
        ? { health: "CONFIG_REQUIRED" as const, detail: status.reason }
        : { health: "NOT_CONNECTED" as const, detail: status.reason };

  return {
    id: "google-maps",
    name: "Google Maps",
    subtitle: "Maps Platform — map, places, routing, geocoding",
    category: "maps",
    ...withCheck(base, recallCheck(userId, "google-maps")),
    capabilities,
    account: null,
    usage,
    effectiveSource: "server environment",
    actions: { testable: server },
  };
}

function describeWhatsApp(userId: string): IntegrationView {
  const configured = isWhatsAppConfigured();

  const capabilities: IntegrationCapability[] = [
    { id: "whatsapp.inbound", label: "Inbound messages", available: configured },
    { id: "whatsapp.webhook", label: "Signed webhook", available: configured },
    // The one write. Marked, so a CONNECTED card cannot be read as "this
    // dashboard can message customers" — it cannot; `whatsapp.send` is
    // EXTERNAL_SIDE_EFFECT and stops at the approval boundary.
    { id: "whatsapp.send", label: "Outbound send", available: configured, requiresApproval: true },
  ];

  const base = configured
    ? { health: "UNVERIFIED" as const, detail: "Configured from server environment. Test to verify the token." }
    : {
        health: "CONFIG_REQUIRED" as const,
        detail:
          "Not configured on the server. WhatsApp needs its four environment variables set at deploy time, because the inbound webhook must verify Meta's signature before any user session exists.",
      };

  return {
    id: "whatsapp",
    name: "WhatsApp Business",
    subtitle: "Cloud API — inbound webhook, approval-gated outbound",
    category: "communication",
    ...withCheck(base, recallCheck(userId, "whatsapp")),
    capabilities,
    account: configured
      ? { label: `Phone number ID ${createWhatsAppConfig().phoneNumberId}` }
      : null,
    usage: null,
    effectiveSource: "server environment",
    actions: { testable: configured },
  };
}

/**
 * The configured n8n origin, or null when it is unset OR does not validate.
 *
 * `isN8nConfigured()` answers "are the variables present"; this answers "can
 * the values actually be used". A base URL with no scheme is present but
 * unparseable, and `createN8nConfigFromEnv()` throws on it — which must not take down
 * the integrations page. Never throws, never returns a credential.
 */
function readN8nBaseUrl(): string | null {
  // The one inspection every surface asks (see `inspectN8nConfig`): only a
  // complete, valid configuration has a base URL worth showing.
  if (inspectN8nConfig().state !== "VALID") return null;
  try {
    return createN8nConfigFromEnv().baseUrl;
  } catch {
    return null;
  }
}

function describeN8n(userId: string, deps?: IntegrationDeps): IntegrationView {
  const baseUrl = readN8nBaseUrl();
  const configured = baseUrl !== null;

  const capabilities: IntegrationCapability[] = [
    { id: "n8n.workflows", label: "Workflow registry", available: configured },
    { id: "n8n.callback", label: "HMAC callback", available: configured },
    { id: "n8n.idempotency", label: "Idempotency keys", available: configured },
    { id: "n8n.trigger", label: "Trigger workflow", available: configured, requiresApproval: true },
  ];

  const base = configured
    ? { health: "UNVERIFIED" as const, detail: "Configured from server environment. Test to verify the API key." }
    : {
        health: "CONFIG_REQUIRED" as const,
        detail:
          "Not configured on the server. n8n needs its base URL, API key and callback secret set at deploy time; the callback authenticates an HMAC over the raw request body.",
      };

  return {
    id: "n8n",
    name: "n8n Automations",
    subtitle: "Workflow triggers behind the approval boundary",
    category: "automation",
    // A verdict is recalled only for a caller who said which owner it is acting
    // under. When describing some OTHER integration this view is built too, with
    // no n8n owner in hand: that shows no verdict, and — importantly — does not
    // evict one, which is still true for the caller it belongs to.
    ...withCheck(
      base,
      deps?.authority && Object.prototype.hasOwnProperty.call(deps.authority, "n8n")
        ? recallCheck(userId, "n8n", n8nAuthority(deps.authority.n8n))
        : null
    ),
    capabilities,
    // The base URL is operator configuration, not a secret — the API key is the
    // secret and never appears here.
    account: baseUrl ? { label: baseUrl } : null,
    usage: null,
    effectiveSource: "server environment",
    actions: { testable: configured },
  };
}

/**
 * Stage 1 (integration reliability) — what JARVIS's Meta TOOLS run on.
 *
 * The tool registry binds Meta credentials from the deployment's environment,
 * once, when the container is built (`createMetaToolRegistry`). Nothing reads
 * the credentials a user stored: not at startup, not after a restart, not per
 * request. So whether the Meta tools can do anything for a caller depends on
 * exactly one fact — the deployment's connection is set up AND this caller may
 * use it (`allowShared`, decided by the shared-connection check, never here).
 *
 * Every surface that says "Meta is connected" asks this one predicate, so the
 * view, the connection state, the permissions and the test cannot disagree
 * about what the tools will actually use.
 */
export function metaToolsUseDeployment(allowShared: boolean): boolean {
  return allowShared && Boolean(process.env.META_ACCESS_TOKEN && process.env.META_AD_ACCOUNT_ID);
}

/** The sentence every surface uses for a Meta credential a user stored. */
export const META_STORED_NOT_USED =
  "JARVIS's Meta tools do not use stored credentials; they run only on the connection the server is configured with.";

async function describeMeta(userId: string, deps: IntegrationDeps): Promise<IntegrationView> {
  const stored = await deps.readMetaCredentials(userId);
  const own = Boolean(stored?.accessToken && stored?.adAccountId);
  // What the tools actually run on — not what is stored.
  const toolsUseDeployment = metaToolsUseDeployment(deps.allowSharedMeta !== false);
  // A caller can still TEST credentials of their own; that verifies a token,
  // and says nothing about what the tools run on.
  const testable = own || toolsUseDeployment;

  const capabilities: IntegrationCapability[] = [
    { id: "meta.accounts", label: "Ad accounts", available: toolsUseDeployment },
    { id: "meta.campaigns", label: "Campaigns", available: toolsUseDeployment },
    { id: "meta.adsets", label: "Ad sets", available: toolsUseDeployment },
    { id: "meta.ads", label: "Ads", available: toolsUseDeployment },
    { id: "meta.insights", label: "Insights", available: toolsUseDeployment },
    // Every Meta write is EXTERNAL_SIDE_EFFECT or FINANCIAL and approval-gated.
    // The dashboard proposes nothing and executes nothing.
    { id: "meta.writes", label: "Budget & status changes", available: toolsUseDeployment, requiresApproval: true },
  ];

  const base = toolsUseDeployment
    ? {
        health: "UNVERIFIED" as const,
        detail: own
          ? `Credentials present. Test to verify them against the Graph API. ${META_STORED_NOT_USED}`
          : "Credentials present. Test to verify them against the Graph API.",
      }
    : own
      ? {
          // Set up is not the same as usable: nothing the tools can run on is
          // configured for this caller.
          health: "CONFIG_REQUIRED" as const,
          detail: `Your stored credentials can be tested, but nothing is connected for JARVIS to use. ${META_STORED_NOT_USED}`,
        }
      : { health: "NOT_CONNECTED" as const, detail: "No credentials stored." };

  const remembered = testable ? recallCheck(userId, "meta") : null;
  let verdict = withCheck(base, remembered);
  if (own && remembered && !toolsUseDeployment) {
    // Nothing the tools can run on is configured for this caller, so the base
    // above would hide what their last test of their own token found — a
    // rejected token must still read as one. The result is capped: a passing
    // test proves the token, never a connection.
    const capped = remembered.health === "CONNECTED" ? "DEGRADED" : remembered.health;
    verdict = {
      health: capped,
      detail: remembered.detail.includes(META_STORED_NOT_USED) ? remembered.detail : `${remembered.detail} ${META_STORED_NOT_USED}`,
      lastCheckedAt: new Date(remembered.checkedAt).toISOString(),
      lastError: capped === "ERROR" || capped === "DEGRADED" ? remembered.detail : null,
    };
  } else if (own && verdict.health === "CONNECTED") {
    // A remembered check on the caller's OWN token proved the token, not the
    // connection the tools use. It can never be reported as CONNECTED.
    verdict = { ...verdict, health: "DEGRADED", detail: `${verdict.detail} ${META_STORED_NOT_USED}` };
  }

  return {
    id: "meta",
    name: "Meta Ads",
    subtitle: "Marketing API — reads open, writes approval-gated",
    category: "advertising",
    ...verdict,
    capabilities,
    // The caller's own stored account is the only identifier shown. The
    // deployment's ad account is an operator identifier, told only where the
    // shared-connection rules allow it, and never added to a personal view.
    account: own
      ? { label: stored?.adAccountId ?? "", detail: "Stored only — not used by JARVIS's Meta tools" }
      : toolsUseDeployment
        ? { label: process.env.META_AD_ACCOUNT_ID ?? "" }
        : stored?.adAccountId
          ? { label: stored.adAccountId, detail: "Stored only — not used by JARVIS's Meta tools" }
          : null,
    usage: null,
    // What the running agent really uses. The tool registry binds the
    // deployment's credentials once, at container build, and never reads
    // stored ones — so a stored credential is never the source.
    effectiveSource: toolsUseDeployment
      ? "server environment"
      : stored?.accessToken || stored?.adAccountId
        ? "none (stored credentials are not used by Meta tools)"
        : "none",
    actions: {
      testable,
      configureUrl: "/credentials/meta",
      disconnectUrl: stored?.accessToken ? "/credentials/meta" : undefined,
    },
  };
}

const MCP_SWITCHED_OFF =
  "Switched off for this deployment. Set JARVIS_MCP_ENABLED=true and restart to use the reviewed MCP servers.";
const MCP_NONE_REGISTERED =
  "No reviewed MCP server is registered on this deployment. A server is added by code review, never at runtime.";

/** The registered servers, or null when MCP is switched off. */
const mcpServers = (deps: IntegrationDeps) => (deps.mcp?.enabled() ? deps.mcp.servers() : null);

/**
 * S8.5 — MCP from configuration alone: switched off, nothing registered, or
 * the servers there are. Starts nothing; only a check (`testMcp`) does.
 */
function describeMcp(userId: string, deps: IntegrationDeps): IntegrationView {
  const servers = mcpServers(deps);
  const base =
    servers === null
      ? { health: "DISABLED" as const, detail: MCP_SWITCHED_OFF }
      : servers.length === 0
        ? { health: "NOT_CONNECTED" as const, detail: MCP_NONE_REGISTERED }
        : {
            health: "UNVERIFIED" as const,
            detail: `Reviewed MCP servers: ${servers.map((s) => s.serverId).join(", ")}. Test to start them and verify them against their review.`,
          };

  return {
    id: "mcp",
    name: "MCP Servers",
    subtitle: "Reviewed local tool servers — read-only tools for owners and admins",
    category: "automation",
    ...withCheck(base, servers?.length ? recallCheck(userId, "mcp") : null),
    capabilities: [],
    account: null,
    usage: null,
    effectiveSource: "reviewed manifest",
    actions: { testable: Boolean(servers?.length) },
  };
}

/**
 * The OmniRoute configuration as the environment states it: absent, present
 * and usable, or present and unusable — three states with three different
 * fixes. Never throws; an unusable value is described by its field names and
 * rules only, never by the value.
 */
function readOmniRoute(): { config: OmniRouteConfig } | { invalid: string } | null {
  if (!isOmniRouteConfigured()) return null;
  try {
    return { config: createOmniRouteConfig() };
  } catch (error) {
    return { invalid: error instanceof Error ? error.message : "OmniRoute configuration error" };
  }
}

function describeOmniRoute(userId: string): IntegrationView {
  const read = readOmniRoute();
  const config = read && "config" in read ? read.config : null;
  const invalid = read && "invalid" in read ? read.invalid : null;

  const base = config
    ? { health: "UNVERIFIED" as const, detail: "Configured from server environment. Test to verify the gateway and its API key." }
    : invalid
      ? { health: "CONFIG_REQUIRED" as const, detail: `${invalid}. Fix it and restart.` }
      : {
          health: "CONFIG_REQUIRED" as const,
          detail: "Not configured on the server. OmniRoute needs OMNIROUTE_BASE_URL and OMNIROUTE_API_KEY set at deploy time.",
        };

  return {
    id: "omniroute",
    name: "OmniRoute",
    subtitle: "AI gateway — one OpenAI-compatible endpoint in front of many model providers",
    category: "ai",
    ...withCheck(base, recallCheck(userId, "omniroute")),
    capabilities: [{ id: "omniroute.models", label: "Model catalogue", available: config !== null }],
    // The base URL is operator configuration, not a secret, and the config
    // refuses one that embeds a credential — so it is safe to display.
    account: config ? { label: config.baseUrl } : null,
    usage: null,
    effectiveSource: "server environment",
    actions: { testable: config !== null },
  };
}

// ---------------------------------------------------------------------------
// Keys read from the server environment: OpenAI, ElevenLabs, Telegram, Upstox.
//
// Each is configured at deploy time and tested with ONE read that changes
// nothing (a model list, a voice lookup, getMe, one IPO record). None shows an
// identifier the operator did not choose to display, and none holds a key.
// ---------------------------------------------------------------------------

const envSet = (name: string): boolean => Boolean(process.env[name]?.trim());

function envBase(
  required: readonly string[],
  configuredDetail: string,
  missingDetail: string
): { health: IntegrationHealth; detail: string; configured: boolean } {
  const missing = required.filter((name) => !envSet(name));
  if (missing.length === 0) return { health: "UNVERIFIED", detail: configuredDetail, configured: true };
  return {
    health: "CONFIG_REQUIRED",
    detail:
      missing.length === required.length
        ? missingDetail
        : `Partly configured: ${missing.join(", ")} is not set. Add it to the API's .env and restart.`,
    configured: false,
  };
}

function envIntegration(
  userId: string,
  spec: {
    id: string;
    name: string;
    subtitle: string;
    category: IntegrationCategory;
    required: readonly string[];
    configuredDetail: string;
    missingDetail: string;
    capabilities: (configured: boolean) => IntegrationCapability[];
  }
): IntegrationView {
  const { configured, ...base } = envBase(spec.required, spec.configuredDetail, spec.missingDetail);
  return {
    id: spec.id,
    name: spec.name,
    subtitle: spec.subtitle,
    category: spec.category,
    ...withCheck(base, recallCheck(userId, spec.id)),
    capabilities: spec.capabilities(configured),
    account: null,
    usage: null,
    effectiveSource: "server environment",
    actions: { testable: configured },
  };
}

function describeOpenAI(userId: string): IntegrationView {
  return envIntegration(userId, {
    id: "openai",
    name: "OpenAI",
    subtitle: "Chat, embeddings, vision and speech-to-text",
    category: "ai",
    required: ["OPENAI_API_KEY"],
    configuredDetail: "Configured from server environment. Test to verify the API key.",
    missingDetail: "Not configured. Set OPENAI_API_KEY in the API's .env and restart — JARVIS cannot chat without it.",
    capabilities: (on) => [
      { id: "openai.chat", label: "Chat replies", available: on },
      { id: "openai.embeddings", label: "Knowledge embeddings", available: on },
      { id: "openai.stt", label: "Speech-to-text", available: on },
    ],
  });
}

function describeElevenLabs(userId: string): IntegrationView {
  return envIntegration(userId, {
    id: "elevenlabs",
    name: "ElevenLabs",
    subtitle: "Natural voice for spoken replies",
    category: "ai",
    required: ["ELEVENLABS_API_KEY", "ELEVENLABS_VOICE_ID"],
    configuredDetail: "Configured from server environment. Test to verify the API key and the voice.",
    missingDetail:
      "Not configured. Set ELEVENLABS_API_KEY and ELEVENLABS_VOICE_ID in the API's .env and restart. Without them spoken replies use OpenAI's voice.",
    capabilities: (on) => [{ id: "elevenlabs.tts", label: "Text-to-speech", available: on }],
  });
}

function describeTelegram(userId: string): IntegrationView {
  return envIntegration(userId, {
    id: "telegram",
    name: "Telegram",
    subtitle: "Bot for briefings in one private chat",
    category: "communication",
    required: ["TELEGRAM_BOT_TOKEN", "TELEGRAM_ALLOWED_CHAT_ID"],
    configuredDetail: "Configured from server environment. Test to verify the bot token.",
    missingDetail:
      "Not configured. Create a bot with @BotFather, then set TELEGRAM_BOT_TOKEN and TELEGRAM_ALLOWED_CHAT_ID in the API's .env and restart.",
    capabilities: (on) => [
      { id: "telegram.briefing", label: "Morning briefing", available: on && process.env.TELEGRAM_BRIEFING_ENABLED === "true" },
      { id: "telegram.send", label: "Send to the allowed chat", available: on, requiresApproval: true },
    ],
  });
}

function describeUpstox(userId: string): IntegrationView {
  return envIntegration(userId, {
    id: "upstox",
    name: "Upstox",
    subtitle: "Indian IPO calendar (mainboard and SME)",
    category: "data",
    required: ["UPSTOX_ANALYTICS_TOKEN"],
    configuredDetail: "Configured from server environment. Test to verify the Analytics Token.",
    missingDetail:
      "Not configured. Generate an Analytics Token (Upstox Developer Apps, Analytics tab), set UPSTOX_ANALYTICS_TOKEN in the API's .env and restart.",
    capabilities: (on) => [{ id: "upstox.ipos", label: "Open and upcoming IPOs", available: on }],
  });
}

const httpNote = (status?: number): string => (status ? ` (HTTP ${status})` : "");

async function testOpenAI(): Promise<CheckResult> {
  const now = new Date().toISOString();
  const apiKey = process.env.OPENAI_API_KEY?.trim();
  if (!apiKey) return { health: "CONFIG_REQUIRED", detail: "OPENAI_API_KEY is not set.", checkedAt: now };
  const result = await checkOpenAIConnection({ apiKey });
  if (result.ok) {
    return { health: "CONNECTED", detail: `OpenAI accepted the API key; ${result.modelCount} models are available.`, checkedAt: now };
  }
  switch (result.reason) {
    case "UNAUTHORIZED":
      return { health: "ERROR", detail: `OpenAI rejected the API key${httpNote(result.httpStatus)}. Create a new key and update OPENAI_API_KEY.`, checkedAt: now };
    case "HTTP_ERROR":
      return { health: "DEGRADED", detail: `OpenAI answered with an error${httpNote(result.httpStatus)}.`, checkedAt: now };
    case "TIMEOUT":
      return { health: "ERROR", detail: "OpenAI did not respond in time.", checkedAt: now };
    default:
      return { health: "ERROR", detail: "OpenAI could not be reached from the API server.", checkedAt: now };
  }
}

async function testElevenLabs(): Promise<CheckResult> {
  const now = new Date().toISOString();
  const apiKey = process.env.ELEVENLABS_API_KEY?.trim();
  const voiceId = process.env.ELEVENLABS_VOICE_ID?.trim();
  if (!apiKey || !voiceId) {
    return { health: "CONFIG_REQUIRED", detail: "ELEVENLABS_API_KEY and ELEVENLABS_VOICE_ID must both be set.", checkedAt: now };
  }
  const result = await checkElevenLabsConnection({ apiKey, voiceId });
  if (result.ok) {
    return result.voiceVerified
      ? { health: "CONNECTED", detail: `ElevenLabs accepted the API key; voice ${result.voiceName ? `"${result.voiceName}"` : "found"}.`, checkedAt: now }
      : {
          health: "CONNECTED",
          detail: "ElevenLabs accepted the API key. The key may not read voices, so the voice id could not be confirmed.",
          checkedAt: now,
        };
  }
  switch (result.reason) {
    case "UNAUTHORIZED":
      return { health: "ERROR", detail: `ElevenLabs rejected the API key${httpNote(result.httpStatus)}. Update ELEVENLABS_API_KEY.`, checkedAt: now };
    case "VOICE_NOT_FOUND":
      return { health: "DEGRADED", detail: "ElevenLabs accepted the key but has no voice with ELEVENLABS_VOICE_ID. Copy the id from your Voice Library.", checkedAt: now };
    case "HTTP_ERROR":
      return { health: "DEGRADED", detail: `ElevenLabs answered with an error${httpNote(result.httpStatus)}.`, checkedAt: now };
    case "TIMEOUT":
      return { health: "ERROR", detail: "ElevenLabs did not respond in time.", checkedAt: now };
    default:
      return { health: "ERROR", detail: "ElevenLabs could not be reached from the API server.", checkedAt: now };
  }
}

async function testTelegram(): Promise<CheckResult> {
  const now = new Date().toISOString();
  if (!isTelegramConfigured()) {
    return { health: "CONFIG_REQUIRED", detail: "TELEGRAM_BOT_TOKEN and TELEGRAM_ALLOWED_CHAT_ID must both be set.", checkedAt: now };
  }
  let config;
  try {
    config = createTelegramConfig();
  } catch (error) {
    // Field names and fixed sentences only: the config never echoes a value.
    return { health: "CONFIG_REQUIRED", detail: error instanceof Error ? error.message : "Telegram configuration error.", checkedAt: now };
  }
  const result = await checkTelegramBot(config);
  if (result.ok) {
    return { health: "CONNECTED", detail: `Telegram accepted the bot token${result.username ? ` (@${result.username})` : ""}.`, checkedAt: now };
  }
  switch (result.reason) {
    case "UNAUTHORIZED":
      return { health: "ERROR", detail: "Telegram rejected the bot token. Get a fresh one from @BotFather and update TELEGRAM_BOT_TOKEN.", checkedAt: now };
    case "HTTP_ERROR":
      return { health: "DEGRADED", detail: `Telegram answered with an error${httpNote(result.httpStatus)}.`, checkedAt: now };
    default:
      return { health: "ERROR", detail: "Telegram could not be reached from the API server.", checkedAt: now };
  }
}

async function testUpstox(): Promise<CheckResult> {
  const now = new Date().toISOString();
  if (!upstoxTokenFrom()) return { health: "CONFIG_REQUIRED", detail: "UPSTOX_ANALYTICS_TOKEN is not set.", checkedAt: now };
  const result = await checkUpstoxToken();
  if (result.ok) return { health: "CONNECTED", detail: "Upstox accepted the Analytics Token; the IPO list was read.", checkedAt: now };
  switch (result.reason) {
    case "UNAUTHORIZED":
      return { health: "ERROR", detail: "Upstox rejected the Analytics Token. It may have expired or been revoked; generate a new one.", checkedAt: now };
    case "HTTP_ERROR":
      return { health: "DEGRADED", detail: `Upstox answered with an error${httpNote(result.httpStatus)}.`, checkedAt: now };
    default:
      return { health: "ERROR", detail: "Upstox could not be reached from the API server.", checkedAt: now };
  }
}

/** Current Maps usage, or null when the guard is not installed. */
async function readMapsUsage(): Promise<IntegrationUsage | null> {
  const guard = getMapsUsageGuard();
  if (!guard) return null;
  try {
    const status = await guard.status();
    return {
      used: status.used,
      limit: status.limit,
      percentUsed: status.percentUsed,
      level: status.level,
      blocked: status.blocked,
    };
  } catch {
    // A counter that cannot be read is reported as absent, never as zero — a
    // zero here would read as "no usage" and hide a real problem.
    return null;
  }
}

/** Every integration, for one user. */
export async function listIntegrations(
  userId: string,
  deps: IntegrationDeps
): Promise<IntegrationView[]> {
  const usage = await readMapsUsage();
  const [google, meta] = await Promise.all([
    describeGoogle(userId, deps),
    describeMeta(userId, deps),
  ]);

  return [
    google,
    describeGoogleMapsIntegration(userId, usage),
    describeWhatsApp(userId),
    describeN8n(userId, deps),
    meta,
    describeMcp(userId, deps),
    describeOmniRoute(userId),
    describeOpenAI(userId),
    describeElevenLabs(userId),
    describeTelegram(userId),
    describeUpstox(userId),
  ];
}

export async function getIntegration(
  userId: string,
  id: string,
  deps: IntegrationDeps
): Promise<IntegrationView | null> {
  const all = await listIntegrations(userId, deps);
  return all.find((i) => i.id === id) ?? null;
}

// ---------------------------------------------------------------------------
// Connection tests
//
// Each one is the CHEAPEST call that actually proves the credential works, and
// every one is a READ. None of them changes state anywhere.
// ---------------------------------------------------------------------------

/** Trims a provider's rejection notice to something safe to display. */
function safeMessage(error: unknown, fallback: string): string {
  const message = error instanceof Error ? error.message : fallback;
  // A rejection notice, never credential material — and bounded, so a provider
  // cannot push an essay into the UI or the audit log.
  return message.slice(0, 300);
}

async function testGoogle(userId: string, deps: IntegrationDeps): Promise<CheckResult> {
  const now = new Date().toISOString();
  if (!deps.googleConnections) {
    return { health: "DISABLED", detail: "Google OAuth is not enabled on this server.", checkedAt: now };
  }

  const connection = await deps.googleConnections.findByUser(userId);
  if (!connection) {
    return { health: "NOT_CONNECTED", detail: "No Google account is connected.", checkedAt: now, basis: "stored_state", outcome: "not_connected" };
  }

  // Phase 2A: when the provider-backed check is wired, it answers. It reads the
  // grant's scopes and obtains a token (contacting Google only to refresh a
  // stale one). Whether Google was contacted is decided by the stored expiry,
  // never assumed: a still-valid token is not re-verified, and the verdict says
  // so instead of calling itself provider-verified.
  if (deps.googleHealth) {
    const contactedGoogle = connection.expiresAt.getTime() <= Date.now();
    const snapshot = await deps.googleHealth.check(userId);
    return fromGoogleSnapshot(snapshot, contactedGoogle ? "provider" : "stored_state", now);
  }

  // An expired access token is not a failure — the refresh token is what the
  // connection is for — but it IS a state the operator should see, because a
  // refresh that has been revoked upstream looks exactly like this until the
  // next call fails.
  if (connection.expiresAt.getTime() <= Date.now()) {
    return {
      health: "DEGRADED",
      detail: `Access token expired at ${connection.expiresAt.toISOString()}. It will be refreshed on the next Ads call; if that fails, reconnect.`,
      checkedAt: now,
      basis: "stored_state",
      outcome: "verification_unavailable",
    };
  }

  // A grant the user revoked at Google's end still has a local row until
  // something tries to use it. `revokedAt` is set by the disconnect path and by
  // a refused refresh, and it is the one state a retry cannot clear.
  if (connection.revokedAt != null) {
    return {
      health: "NEEDS_REAUTH",
      detail: "The Google grant has been revoked. Reconnect to authorize again.",
      checkedAt: now,
      basis: "stored_state",
      outcome: "reauthorization_required",
    };
  }

  return {
    health: "CONNECTED",
    detail: `Connected as ${connection.googleAccountEmail} with ${connection.scopes.length} scope(s).`,
    checkedAt: now,
    // Only the stored connection was read: Google was not contacted.
    basis: "stored_state",
    outcome: "verified",
  };
}

/** The Google health snapshot as a connection-test result. The words are the snapshot's own. */
function fromGoogleSnapshot(
  snapshot: IntegrationHealthSnapshot,
  basis: IntegrationVerificationBasis,
  checkedAt: string
): CheckResult {
  const notContacted = basis === "stored_state" ? " Google was not contacted: the stored access token is still valid." : "";
  const base = { checkedAt, basis } as const;
  switch (snapshot.status) {
    case "connected":
      return { ...base, health: "CONNECTED", outcome: "verified", detail: snapshot.summary + notContacted };
    case "needs_reauth":
      return { ...base, health: "NEEDS_REAUTH", outcome: "reauthorization_required", detail: snapshot.summary };
    case "permission_missing":
      // Working, but not for everything: degraded, and named as a permission problem.
      return { ...base, health: "DEGRADED", outcome: "permission_missing", detail: snapshot.summary + notContacted };
    case "configuration_missing":
      return { ...base, health: "CONFIG_REQUIRED", outcome: "not_configured", detail: snapshot.summary };
    case "not_configured":
      return { ...base, health: "NOT_CONNECTED", outcome: "not_connected", detail: snapshot.summary };
    default:
      // The check could not be completed: not a verdict about the grant.
      return { ...base, health: "ERROR", outcome: "verification_unavailable", detail: snapshot.summary };
  }
}

async function testGoogleMaps(): Promise<CheckResult> {
  const now = new Date().toISOString();
  const config = createGoogleMapsConfig();

  if (!config.serverKey) {
    return {
      health: "CONFIG_REQUIRED",
      detail: "No server key is set, so places, routing and geocoding fall back to OpenStreetMap.",
      checkedAt: now,
    };
  }

  // A real geocode through the EXISTING provider, which means it passes the
  // monthly usage guard like every other Maps call. A test that bypassed the
  // guard would be a hole in the cost ceiling.
  const result = await geocode("Nagpur, India", 1);

  if (result.data?.[0] && result.meta.source.includes("Google")) {
    return {
      health: config.browserKey ? "CONNECTED" : "DEGRADED",
      detail: config.browserKey
        ? "Geocoding, Places and Routes verified against Google. Browser key present, so the map renders."
        : "Server key verified. No browser key, so the interactive map cannot render.",
      checkedAt: now,
    };
  }

  return {
    health: "ERROR",
    detail: result.meta.reason ?? "Google Maps did not answer the verification request.",
    checkedAt: now,
  };
}

async function testWhatsApp(): Promise<CheckResult> {
  const now = new Date().toISOString();
  if (!isWhatsAppConfigured()) {
    return { health: "CONFIG_REQUIRED", detail: "WhatsApp is not configured on the server.", checkedAt: now };
  }

  const config = createWhatsAppConfig();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);

  try {
    // Reading the phone number's own metadata: the cheapest call that proves
    // the token is valid AND scoped to this number. A read, with no recipient
    // and no message — sending anything from a connection test would route
    // around the approval boundary.
    const res = await fetch(
      `https://graph.facebook.com/${config.apiVersion}/${encodeURIComponent(config.phoneNumberId)}?fields=id,verified_name`,
      { signal: controller.signal, headers: { Authorization: `Bearer ${config.accessToken}` } }
    );
    const body = (await res.json()) as {
      id?: string;
      verified_name?: string;
      error?: { message?: string; type?: string };
    };

    if (res.ok && body.id) {
      return {
        health: "CONNECTED",
        detail: `Token verified for ${body.verified_name ?? "phone number"} ${body.id}.`,
        checkedAt: now,
      };
    }

    return {
      health: res.status === 401 || res.status === 403 ? "ERROR" : "DEGRADED",
      // Meta's own rejection text says whether the token expired or lacks a
      // permission, which is what an operator needs. It is not credential
      // material, and it is truncated.
      detail: (body.error?.message ?? `WhatsApp rejected the request (HTTP ${res.status}).`).slice(0, 300),
      checkedAt: now,
    };
  } catch (error) {
    return { health: "ERROR", detail: safeMessage(error, "WhatsApp could not be reached."), checkedAt: now };
  } finally {
    clearTimeout(timer);
  }
}

async function testN8n(): Promise<CheckResult> {
  const now = new Date().toISOString();
  // Nothing set, or only some of it: not configured. A configuration that is
  // complete but invalid falls through to the validator below, which names the
  // fields — "configured wrongly" is a different fix from "not configured".
  const inspection = inspectN8nConfig();
  if (inspection.state === "NOT_CONFIGURED" || inspection.state === "PARTIAL") {
    return { health: "CONFIG_REQUIRED", detail: "n8n is not configured on the server.", checkedAt: now };
  }

  let config: N8nConfig;
  try {
    config = createN8nConfigFromEnv();
  } catch (error) {
    // Present but unusable — most often a base URL with no scheme. The thrown
    // message names FIELDS only, never values, so it is safe to surface. This
    // is the difference between "not configured" and "configured wrongly",
    // which are different fixes.
    return {
      health: "ERROR",
      detail: `n8n configuration is invalid: ${error instanceof Error ? error.message : "unknown"}`,
      checkedAt: now,
    };
  }

  // One read through the SAME provider the trigger tool uses. The URL is built
  // from the server-configured origin only (no caller input can redirect it),
  // the key travels in the X-N8N-API-KEY header, and nothing is written.
  const result = await createN8nProvider({ config }).checkConnection();

  if (result.ok) {
    return {
      health: "CONNECTED",
      detail: `n8n reachable at ${new URL(config.baseUrl).origin} and the API key was accepted.`,
      checkedAt: now,
    };
  }

  const { error } = result;
  if (error.httpStatus === 401 || error.httpStatus === 403) {
    return { health: "ERROR", detail: "n8n rejected the API key.", checkedAt: now };
  }
  if (error.code === "TOOL_TIMEOUT") {
    return { health: "ERROR", detail: "n8n did not respond in time.", checkedAt: now };
  }
  if (error.httpStatus !== undefined) {
    return { health: "DEGRADED", detail: `n8n answered with HTTP ${error.httpStatus}.`, checkedAt: now };
  }
  // No HTTP status means the request never produced a response, or n8n answered
  // with a shape this integration cannot read. Neither is a working connection.
  return {
    health: "ERROR",
    detail: "n8n could not be reached or answered with an unexpected response.",
    checkedAt: now,
  };
}

async function testMeta(userId: string, deps: IntegrationDeps): Promise<CheckResult> {
  const now = new Date().toISOString();
  const stored = await deps.readMetaCredentials(userId);

  // One whole set of credentials or the other — never a mix. Phase 17: taking
  // the token and the account separately let an account that stored only an
  // ad account id test the DEPLOYMENT's token against an account of its
  // choosing. A user's own set is used only when it is complete; otherwise the
  // deployment's — and that only where the caller may use it.
  const own =
    stored?.accessToken && stored?.adAccountId
      ? { accessToken: stored.accessToken, adAccountId: stored.adAccountId }
      : null;
  const shared =
    deps.allowSharedMeta !== false && process.env.META_ACCESS_TOKEN && process.env.META_AD_ACCOUNT_ID
      ? { accessToken: process.env.META_ACCESS_TOKEN, adAccountId: process.env.META_AD_ACCOUNT_ID }
      : null;
  const credentials = own ?? shared;
  if (!credentials) {
    return { health: "NOT_CONNECTED", detail: "Save credentials before testing the connection.", checkedAt: now };
  }
  const { accessToken, adAccountId } = credentials;

  try {
    const provider = createMetaGraphProvider({
      accessToken,
      adAccountId,
      ...(process.env.META_GRAPH_API_VERSION ? { apiVersion: process.env.META_GRAPH_API_VERSION } : {}),
    });
    const result = await provider.getAdAccounts({ limit: 1 });
    const accounts = Array.isArray(result) ? result : ((result as { data?: unknown[] })?.data ?? []);

    // The caller's OWN token proved the token — not the connection the tools
    // run on, which is the deployment's. Reporting CONNECTED for it would say
    // the tools work; they do not use it. DEGRADED is "reachable, not fully
    // working", and the detail says why.
    if (own) {
      return {
        health: "DEGRADED",
        detail: `Your stored token is valid for the Meta Graph API (${accounts.length} account(s) visible). ${META_STORED_NOT_USED}`,
        checkedAt: now,
      };
    }

    return {
      health: "CONNECTED",
      detail: `Verified against the Meta Graph API. ${accounts.length} account(s) visible.`,
      checkedAt: now,
    };
  } catch (error) {
    return {
      health: "ERROR",
      detail: safeMessage(error, "The provider rejected the credentials."),
      checkedAt: now,
    };
  }
}

/**
 * OmniRoute: the model list, read with the key, and once more without it.
 *
 * A gateway that answers the keyless request too is DEGRADED, never CONNECTED:
 * it works, but "the key was accepted" would be a claim about a key nothing
 * checked, and the providers behind it are open to anyone who can reach it.
 * "Key accepted" is said only when the keyless request was refused. Every
 * detail is fixed wording plus the configured origin and a status code;
 * nothing the gateway says is repeated.
 */
async function testOmniRoute(): Promise<CheckResult> {
  const now = new Date().toISOString();
  const read = readOmniRoute();
  if (!read) {
    return { health: "CONFIG_REQUIRED", detail: "OmniRoute is not configured on the server.", checkedAt: now };
  }
  if ("invalid" in read) {
    return { health: "ERROR", detail: `${read.invalid}.`, checkedAt: now };
  }

  const { config } = read;
  const at = new URL(config.baseUrl).origin;
  const result = await checkOmniRouteConnection(config);

  if (!result.ok) {
    switch (result.reason) {
      case "UNAUTHORIZED":
        return { health: "ERROR", detail: "OmniRoute rejected the API key.", checkedAt: now };
      case "NOT_FOUND":
        return {
          health: "ERROR",
          detail: `OmniRoute has no model list at ${omniRouteModelsUrl(config)}. Check that OMNIROUTE_BASE_URL is the gateway's /v1 base.`,
          checkedAt: now,
        };
      case "REDIRECTED":
        return {
          health: "ERROR",
          detail: `OmniRoute answered with a redirect (HTTP ${result.httpStatus}), which JARVIS does not follow with the API key. Point OMNIROUTE_BASE_URL at the final address.`,
          checkedAt: now,
        };
      case "HTTP_ERROR":
        return { health: "DEGRADED", detail: `OmniRoute answered with HTTP ${result.httpStatus}.`, checkedAt: now };
      case "TIMEOUT":
        return { health: "ERROR", detail: "OmniRoute did not respond in time.", checkedAt: now };
      case "UNREACHABLE":
        return {
          health: "ERROR",
          detail: `OmniRoute could not be reached at ${at}. From inside Docker, the host's gateway is host.docker.internal, not localhost.`,
          checkedAt: now,
        };
      case "UNEXPECTED_RESPONSE":
        return {
          health: "ERROR",
          detail: "OmniRoute answered with something that is not an OpenAI-compatible model list.",
          checkedAt: now,
        };
    }
  }

  const models = `${result.modelCount} model${result.modelCount === 1 ? "" : "s"}`;

  if (result.keyRequired === false) {
    return {
      health: "DEGRADED",
      detail: `OmniRoute at ${at} offers ${models}, but it answers without an API key too, so the key was not checked and anyone who can reach the gateway can use the providers behind it. Set REQUIRE_API_KEY=true on OmniRoute.`,
      checkedAt: now,
    };
  }
  if (result.modelCount === 0) {
    return {
      health: "DEGRADED",
      detail: `OmniRoute at ${at} accepted the API key but offers no models. Connect a provider in the OmniRoute dashboard.`,
      checkedAt: now,
    };
  }
  return {
    health: "CONNECTED",
    detail:
      result.keyRequired === true
        ? `OmniRoute reachable at ${at}; the API key was accepted and ${models} are offered.`
        : `OmniRoute reachable at ${at} with ${models}. Whether it requires an API key could not be confirmed.`,
    checkedAt: now,
  };
}

/** S8.5 — what went wrong with one server, in fixed words. Never the server's own text. */
const MCP_FAILURE: Readonly<Record<McpFailureCode, string>> = {
  SERVER_UNAVAILABLE: "is unavailable",
  INITIALIZATION_FAILED: "did not finish starting",
  SCHEMA_INVALID: "no longer matches its review",
  TIMEOUT: "timed out",
  AUTH_FAILURE: "refused JARVIS's credentials — the operator must update them",
  RATE_LIMITED: "is rate-limiting JARVIS",
  RESPONSE_TOO_LARGE: "sent more output than allowed",
  TOOL_NOT_FOUND: "failed its check",
  INVALID_ARGUMENTS: "failed its check",
  CANCELLED: "failed its check",
  REMOTE_ERROR: "failed its check",
  UNKNOWN: "failed its check",
};

/** What drifted from the review. Never a tool name: a live one is the server's own text. */
const MCP_DRIFT: Readonly<Record<McpDriftKind, string>> = {
  SERVER_INFO_MISMATCH: "another server name or version",
  MISSING_TOOL: "a reviewed tool is missing",
  UNEXPECTED_TOOL: "an unreviewed tool is offered",
  DUPLICATE_TOOL: "a tool is listed twice",
  FINGERPRINT_MISMATCH: "a reviewed tool has changed",
  INVALID_TOOL: "an unreadable tool listing",
};

function mcpOutcome(serverId: string, result: McpConnectResult): string {
  if (result.ok) return `${serverId} verified`;
  const drift = [...new Set((result.failure.drift ?? []).map((d) => MCP_DRIFT[d.kind]))];
  return `${serverId} ${MCP_FAILURE[result.failure.code]}${drift.length > 0 ? ` (${drift.join(", ")})` : ""}`;
}

/**
 * S8.5 — every registered MCP server through S8.2's own verification: an idle
 * server is started and verified, a running one is listed again and compared
 * with its review. Nothing is registered, granted or remembered here except
 * the verdict, and nothing retries — an open breaker answers for itself.
 *
 * One verdict, deterministically: every server verified → CONNECTED; none →
 * ERROR; some → DEGRADED. Each server is named with its own outcome, in
 * manifest order, so one cannot hide another — and a check that throws counts
 * against its own server alone.
 */
async function testMcp(deps: IntegrationDeps): Promise<CheckResult> {
  const now = new Date().toISOString();
  const servers = mcpServers(deps);
  if (servers === null) return { health: "DISABLED", detail: MCP_SWITCHED_OFF, checkedAt: now };
  if (servers.length === 0) return { health: "NOT_CONNECTED", detail: MCP_NONE_REGISTERED, checkedAt: now };

  const results = await Promise.all(
    servers.map((server) =>
      server.verify().catch((): McpConnectResult => ({ ok: false, failure: mcpFailure("UNKNOWN") }))
    )
  );
  const verified = results.filter((result) => result.ok).length;
  const outcomes = servers.map((server, i) => mcpOutcome(server.serverId, results[i]!)).join("; ");

  if (verified === servers.length) {
    return { health: "CONNECTED", detail: `Verified against the review: ${outcomes}.`, checkedAt: now };
  }
  if (verified === 0) {
    return { health: "ERROR", detail: `No reviewed MCP server is working: ${outcomes}.`, checkedAt: now };
  }
  return {
    health: "DEGRADED",
    detail: `${verified} of ${servers.length} reviewed MCP servers verified: ${outcomes}.`,
    checkedAt: now,
  };
}

/** S8.7 — how a failed server's tools are presented. Fixed: never the server's own text. */
const MCP_TOOL_UNAVAILABLE = Object.freeze({
  reason: "This reviewed MCP server failed its last start or check, so its tools are refused until it passes again.",
  requiredAction: "Run Test Connection on MCP Servers in the Integration Center to check it again.",
});

/**
 * S8.7 — whether a reviewed MCP tool should be presented as unavailable: its
 * server's managed connection failed its last start or check, or was closed.
 * Read-only — it looks at the state S8.2 already keeps and never starts,
 * lists or verifies anything. A server not yet started, starting or verified
 * keeps its presentation; anything not a registered server's tool gets null.
 */
export function mcpToolUnavailable(
  servers: readonly { readonly serverId: string; getState(): string }[],
  toolId: string
): { reason: string; requiredAction: string } | null {
  const [namespace, serverId] = toolId.split(".");
  if (namespace !== "mcp") return null;
  const state = servers.find((server) => server.serverId === serverId)?.getState();
  return state === "failed" || state === "closed" ? MCP_TOOL_UNAVAILABLE : null;
}

/**
 * Runs one integration's connection test and remembers the verdict.
 *
 * Returns null for an unknown id so the route can answer 404 rather than
 * inventing a result.
 */
export async function runCheck(
  userId: string,
  id: string,
  deps: IntegrationDeps
): Promise<CheckResult | null> {
  let result: CheckResult | null = null;

  switch (id) {
    case "google":
      result = await testGoogle(userId, deps);
      break;
    case "google-maps":
      result = await testGoogleMaps();
      break;
    case "whatsapp":
      result = await testWhatsApp();
      break;
    case "n8n":
      result = await testN8n();
      break;
    case "meta":
      result = await testMeta(userId, deps);
      break;
    case "mcp":
      result = await testMcp(deps);
      break;
    case "omniroute":
      result = await testOmniRoute();
      break;
    case "openai":
      result = await testOpenAI();
      break;
    case "elevenlabs":
      result = await testElevenLabs();
      break;
    case "telegram":
      result = await testTelegram();
      break;
    case "upstox":
      result = await testUpstox();
      break;
    default:
      return null;
  }

  // A verdict that did not say what it reached is a provider check: every test
  // other than Google's reads the provider itself.
  const classified: CheckResult = {
    ...result,
    basis: result.basis ?? "provider",
    outcome: result.outcome ?? outcomeOfHealth(result.health),
  };
  rememberCheck(userId, id, classified, id === "n8n" ? n8nAuthority(deps.authority?.n8n) : null);
  return classified;
}

/** The ids this registry knows. Used to reject unknown paths early. */
export const INTEGRATION_IDS = [
  "google",
  "google-maps",
  "whatsapp",
  "n8n",
  "meta",
  "mcp",
  "omniroute",
  "openai",
  "elevenlabs",
  "telegram",
  "upstox",
] as const;
