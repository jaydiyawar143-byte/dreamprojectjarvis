// ---------------------------------------------------------------------------
// Integration Reliability, Stage 2 — which tools an integration's Enabled /
// Disabled switch governs, and how that switch is read.
//
// A user can switch an integration off without discarding its credential
// (`integration.disable`). Until Stage 2 only the REST/command path and the
// Google services honoured it. This file is the one authoritative answer to
// "does the switch for integration X decide whether tool T may run?".
//
// Three DISJOINT categories, and every registered tool is in exactly one:
//
//   GATED                 the tool reaches the integration's provider (or, for n8n,
//                         the n8n instance). Refused while the integration is off.
//   MANAGEMENT_EXEMPT     the tool is how a person looks at, changes or re-enables
//                         an integration. Gating it would make a switched-off
//                         integration impossible to switch back on.
//   NOT_INTEGRATION_BACKED  the tool does not reach any switchable integration
//                         (JARVIS's own store, the browser, the desktop, ...).
//
// A tool in none of them is UNCLASSIFIED. The gate allows it (it cannot refuse
// what it does not know), and `apps/api/test/integration-state-coverage-s2`
// fails the build for any registered tool that is unclassified — that test, not
// a runtime guess, is what keeps the table complete.
//
// Classified from what each tool DOES, not from its name. In particular, for
// the `automation.*` family (Stage 2 review of the implementations):
//
//   automation.library.sync              reads n8n pages            -> GATED (n8n)
//   automation.library.allowlist.add     reads n8n once, registers  -> GATED (n8n)
//   automation.library.search/status/    read the stored catalogue  -> not backed
//     inspect, ...allowlist.propose      only; propose makes an approval
//   automation.workflow.match, .draft.*  JARVIS's own store; the
//                                        planning service holds no n8n client
//
// Pure: no I/O, no clock.
// ---------------------------------------------------------------------------

import { AUTOMATION_LIBRARY_TOOL_IDS } from "./automation-library.js";
import { AUTOMATION_PLANNING_TOOL_IDS } from "./automation-planning.js";
import { getIntegrationDescriptor } from "./integration-catalog.js";
import { INTEGRATION_IDS, type IntegrationId } from "./types/integration.js";

// ---------------------------------------------------------------------------
// 1. GATED
// ---------------------------------------------------------------------------

/** Tool id -> the integration whose switch decides whether it may run. */
export const INTEGRATION_STATE_GATED_TOOLS: Readonly<Record<string, IntegrationId>> = Object.freeze({
  // Meta Ads — every read, the composite analysis and every write.
  "meta.accounts": "meta",
  "meta.campaigns": "meta",
  "meta.adsets": "meta",
  "meta.ads": "meta",
  "meta.insights": "meta",
  "meta.analyze": "meta",
  "meta.campaign.pause": "meta",
  "meta.campaign.resume": "meta",
  "meta.adset.pause": "meta",
  "meta.adset.resume": "meta",
  "meta.ad.pause": "meta",
  "meta.ad.resume": "meta",
  "meta.campaign.budget.update": "meta",
  "meta.adset.budget.update": "meta",
  "meta.campaign.create": "meta",
  // A marketing publish and its checks reach the Meta connection.
  "marketing.content.publish": "meta",
  "marketing.publish.prepare": "meta",
  "marketing.publish.resolve": "meta",

  // Google — Ads reads share the one `google` switch (there is no Ads id).
  "google.accounts": "google",
  "google.campaigns": "google",
  "google.insights": "google",
  "gmail.listUnread": "google",
  "gmail.search": "google",
  "gmail.getMessage": "google",
  "gmail.getThread": "google",
  "drive.searchFiles": "google",
  "drive.listRecentFiles": "google",
  "drive.getFileMetadata": "google",
  "calendar.listUpcomingEvents": "google",
  "calendar.getEvent": "google",
  "analytics.listProperties": "google",
  "analytics.runReport": "google",
  "google.plan.gmail.createDraft": "google",
  "google.plan.gmail.updateDraft": "google",
  "google.plan.gmail.sendDraft": "google",
  "google.plan.drive.createFolder": "google",
  "google.plan.drive.uploadFile": "google",
  "google.plan.drive.moveFile": "google",
  "google.plan.drive.renameFile": "google",
  "google.plan.calendar.createEvent": "google",
  "google.plan.calendar.updateEvent": "google",
  "google.plan.calendar.deleteEvent": "google",

  // Google Maps — `maps.current.location` reads the stored fix locally, then
  // asks the Maps provider to reverse-geocode it, so it reaches the provider.
  "maps.search": "google-maps",
  "maps.nearby": "google-maps",
  "maps.geocode": "google-maps",
  "maps.reverse.geocode": "google-maps",
  "maps.current.location": "google-maps",
  "maps.route": "google-maps",
  "maps.distance": "google-maps",
  "maps.place": "google-maps",

  "whatsapp.send": "whatsapp",

  // n8n — ACTUAL contact with the instance, and nothing else.
  "n8n.trigger": "n8n",
  [AUTOMATION_LIBRARY_TOOL_IDS.sync]: "n8n",
  [AUTOMATION_LIBRARY_TOOL_IDS.allowlistAdd]: "n8n",
  // Discovery reports on the live connection; adding and approving each make
  // the same single narrow read of n8n as an approved proposal.
  "n8n.workflows.list": "n8n",
  "n8n.access.add": "n8n",
  "n8n.access.review": "n8n",
});

/** `mcp.<server>.<tool>` — a reviewed MCP tool. The whole family is one integration. */
export function isMcpToolId(toolId: string): boolean {
  if (typeof toolId !== "string" || !toolId.startsWith("mcp.")) return false;
  const parts = toolId.split(".");
  return parts.length >= 3 && parts.every((part) => part.length > 0);
}

// ---------------------------------------------------------------------------
// 2. MANAGEMENT_EXEMPT
// ---------------------------------------------------------------------------

/**
 * How a person sees and changes an integration's state. Never gated: an
 * integration that is off must still be able to be switched on, tested,
 * reconnected or inspected. Exact ids, each with its reason.
 */
export const INTEGRATION_STATE_MANAGEMENT_EXEMPT_TOOLS: Readonly<Record<string, string>> = Object.freeze({
  "integration.list": "reads every integration's status, including the disabled ones",
  "integration.status": "reads one integration's status",
  "integration.health": "reads health, which reports DISABLED",
  "integration.permissions": "reads granted permissions",
  "integration.audit": "reads the integration audit trail",
  "integration.test": "the command service refuses a test while off, with its own sentence",
  "integration.validate": "validates a credential without contacting the provider",
  "integration.connect": "starts a connection",
  "integration.configure": "stores configuration",
  "integration.reconnect": "repairs a connection",
  "integration.enable": "the only way back from disabled",
  "integration.disable": "switching off an integration that is already off must stay harmless",
  "integration.disconnect": "removes a connection; must work while disabled",
  "capabilities.list": "reports what is available, including that something is off",
  "capabilities.connected": "reports what is connected",
  "capabilities.integration": "describes one integration",
  "capabilities.permissions": "summarises permissions",
  "self.describe": "describes JARVIS itself",
});

// ---------------------------------------------------------------------------
// 3. NOT_INTEGRATION_BACKED
// ---------------------------------------------------------------------------

/**
 * Tools that are not switchable-integration tools, by exact id. The n8n-local
 * ones are here on purpose: see the header — none of them contacts n8n.
 */
export const INTEGRATION_STATE_NOT_BACKED_TOOLS: Readonly<Record<string, string>> = Object.freeze({
  [AUTOMATION_LIBRARY_TOOL_IDS.search]: "reads the stored catalogue",
  [AUTOMATION_LIBRARY_TOOL_IDS.status]: "reads the stored sync state",
  [AUTOMATION_LIBRARY_TOOL_IDS.inspect]: "reads the stored catalogue row; n8n is not contacted",
  [AUTOMATION_LIBRARY_TOOL_IDS.propose]: "creates an approval from catalogue data; n8n is not contacted",
  [AUTOMATION_PLANNING_TOOL_IDS.match]: "ranks the stored catalogue",
  [AUTOMATION_PLANNING_TOOL_IDS.draftCreate]: "writes JARVIS's own draft store",
  [AUTOMATION_PLANNING_TOOL_IDS.draftRevise]: "writes JARVIS's own draft store",
  [AUTOMATION_PLANNING_TOOL_IDS.draftGet]: "reads JARVIS's own draft store",
  [AUTOMATION_PLANNING_TOOL_IDS.draftList]: "reads JARVIS's own draft store",
  "n8n.access.available": "reads the stored catalogue and assignments; n8n is not contacted",
  "n8n.access.request": "records a request in JARVIS's own store",
  "n8n.access.mine": "reads JARVIS's own requests and assignments",
  "n8n.access.requests": "reads JARVIS's own pending requests",
  "n8n.access.assignments": "reads JARVIS's own assignments",
  "n8n.access.revoke": "removes an assignment from JARVIS's own store; taking access away must work while n8n is off",
  "trading.analyze": "public market data; there is no trading integration to switch off",
});

/**
 * Whole families that reach no switchable integration. `marketing.` excludes
 * the publish ids, which are GATED above: a new publish tool that is not
 * listed there is UNCLASSIFIED, not silently "not backed".
 */
export const INTEGRATION_STATE_NOT_BACKED_PREFIXES: readonly { prefix: string; reason: string; except?: readonly string[] }[] =
  Object.freeze([
    { prefix: "browser.", reason: "the browser service has no integration switch" },
    { prefix: "desktop.", reason: "the desktop agent has its own consent and grant" },
    { prefix: "memory.", reason: "JARVIS's own memory store" },
    { prefix: "tasks.", reason: "JARVIS's own task store" },
    { prefix: "task.", reason: "JARVIS's own task store" },
    { prefix: "knowledge.", reason: "JARVIS's own knowledge store" },
    { prefix: "weather.", reason: "ambient, no integration" },
    { prefix: "market.", reason: "ambient, no integration" },
    { prefix: "system.", reason: "ambient, no integration" },
    { prefix: "time.", reason: "ambient, no integration" },
    { prefix: "proposal.", reason: "JARVIS's own proposal store and local generation" },
    { prefix: "pdf.", reason: "local generation" },
    { prefix: "document.", reason: "local analysis" },
    { prefix: "data.", reason: "local analysis" },
    { prefix: "web.", reason: "public page reads through the page fetcher" },
    {
      prefix: "marketing.",
      reason: "JARVIS's own marketing store; its provider reads go through the gated meta.* tools",
      except: ["marketing.publish.", "marketing.content.publish"],
    },
  ]);

// ---------------------------------------------------------------------------
// Classification
// ---------------------------------------------------------------------------

export type IntegrationStateClass =
  | { kind: "gated"; integration: IntegrationId }
  | { kind: "management_exempt" }
  | { kind: "not_integration_backed" }
  | { kind: "unclassified" };

const hasOwn = (record: object, key: string): boolean => Object.prototype.hasOwnProperty.call(record, key);

export function classifyToolForIntegrationState(toolId: string): IntegrationStateClass {
  if (typeof toolId !== "string" || toolId.length === 0) return { kind: "unclassified" };
  if (hasOwn(INTEGRATION_STATE_GATED_TOOLS, toolId)) return { kind: "gated", integration: INTEGRATION_STATE_GATED_TOOLS[toolId]! };
  if (isMcpToolId(toolId)) return { kind: "gated", integration: "mcp" };
  if (hasOwn(INTEGRATION_STATE_MANAGEMENT_EXEMPT_TOOLS, toolId)) return { kind: "management_exempt" };
  if (hasOwn(INTEGRATION_STATE_NOT_BACKED_TOOLS, toolId)) return { kind: "not_integration_backed" };
  for (const rule of INTEGRATION_STATE_NOT_BACKED_PREFIXES) {
    if (!toolId.startsWith(rule.prefix)) continue;
    if (rule.except?.some((excluded) => toolId.startsWith(excluded))) continue;
    return { kind: "not_integration_backed" };
  }
  return { kind: "unclassified" };
}

/** The integration whose switch governs `toolId`, or null when none does. */
export function integrationStateTargetOf(toolId: string): IntegrationId | null {
  const found = classifyToolForIntegrationState(toolId);
  return found.kind === "gated" ? found.integration : null;
}

// ---------------------------------------------------------------------------
// Strict reading of a stored state value
// ---------------------------------------------------------------------------

export type IntegrationStateReading =
  /** No row, or an empty value: an integration is on until switched off. */
  | { status: "absent" }
  | { status: "enabled" }
  | { status: "disabled" }
  /** Present but not a valid state. NEVER treated as enabled. */
  | { status: "corrupt" };

/**
 * Reads the stored `UserSetting.value` of an integration's state strictly.
 *
 *   null / undefined / ""                    absent  (enabled by default)
 *   {"enabled": true,  ...}                  enabled
 *   {"enabled": false, ...}                  disabled
 *   malformed JSON, an array, a primitive,
 *   a missing or non-boolean `enabled`       corrupt
 *
 * The lenient parser the repository's other callers use degrades all of the
 * "corrupt" cases to enabled, which is right for a status page and wrong for
 * an enforcement point.
 */
export function parseIntegrationStateStrict(raw: string | null | undefined): IntegrationStateReading {
  if (raw === null || raw === undefined || raw === "") return { status: "absent" };
  if (typeof raw !== "string") return { status: "corrupt" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { status: "corrupt" };
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return { status: "corrupt" };
  const enabled = (parsed as Record<string, unknown>).enabled;
  if (enabled === true) return { status: "enabled" };
  if (enabled === false) return { status: "disabled" };
  return { status: "corrupt" };
}

// ---------------------------------------------------------------------------
// Fixed refusal sentences
// ---------------------------------------------------------------------------

function nameOf(integration: IntegrationId): string {
  return getIntegrationDescriptor(integration)?.name ?? integration;
}

/** Shown when the integration is switched off. Names no user, secret or provider detail. */
export function integrationDisabledReason(integration: IntegrationId): string {
  const name = nameOf(integration);
  return `The ${name} integration is switched off. Enable ${name} in the Integration Center, then try again.`;
}

/** Shown when the state is corrupt or could not be read. The same sentence for both: neither says why. */
export function integrationStateUnavailableReason(integration: IntegrationId): string {
  return `The ${nameOf(integration)} integration's status could not be verified, so nothing was done.`;
}

export type IntegrationStateRefusal = { kind: "disabled" | "unavailable"; integration: IntegrationId };

/**
 * Recognises one of the two sentences above, so a route can answer with its own
 * code instead of calling a switched-off integration "not authorized".
 * Exact match only: a different sentence is never read as one of these.
 */
export function recogniseIntegrationStateRefusal(text: unknown): IntegrationStateRefusal | null {
  if (typeof text !== "string") return null;
  for (const integration of INTEGRATION_IDS) {
    if (text === integrationDisabledReason(integration)) return { kind: "disabled", integration };
    if (text === integrationStateUnavailableReason(integration)) return { kind: "unavailable", integration };
  }
  return null;
}
