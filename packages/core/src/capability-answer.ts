// ---------------------------------------------------------------------------
// UEE Phase 1E — a customer-safe answer to a SPECIFIC capability question.
//
// `buildCapabilityBriefing` answers "what can you do?" as a short prose
// briefing, on purpose: no ids, no counts, no list to read out. That is the
// right answer to a general question and no answer at all to the specific ones
// a person actually asks next:
//
//     which of your tools need my approval?
//     can you create a Meta Ads campaign?
//     what do I need to connect before using Google Sheets?
//     which integrations are not connected?
//
// This answers those from the SAME report (`CapabilityService.report(userId)`),
// for the same person, and adds no source of its own. It is a pure function:
// it reads the report it is handed and invents nothing — not a capability, not
// an integration, not a setup step, not a count.
//
// WHAT IT NEVER CARRIES. Tool ids, agents, risk levels, execution kinds or
// origins, audit or rejected-policy detail, account labels, tenant or
// Organization identifiers, credentials, environment variable names. Those are
// the operator's (`/capabilities/diagnostics`) or nobody's. A setup step that
// can only be done on the server is replaced by one fixed sentence that says so.
//
// FOUR STATES, KEPT APART. A capability is exactly one of ready, needs your
// approval, unavailable or planned. `usable` is ready + needs your approval, as
// it always was, and the approval ones are never counted a second time.
// A capability is "ready" only because the report says its provider is
// connected and permitted — never because a tool happens to be registered.
// ---------------------------------------------------------------------------

import { resolveIntegrationAlias } from "./integration-catalog.js";
import { type CapabilityAvailability, type CapabilityReport, type CapabilityView } from "./types/capability.js";
import { maskIdentifiersInText } from "./utils/mask-identifier.js";

export const CAPABILITY_ANSWER_STATUSES = ["ready", "needs_approval", "unavailable", "planned"] as const;
export type CapabilityAnswerStatus = (typeof CAPABILITY_ANSWER_STATUSES)[number];

/** Why something that is not ready is not ready. Provider-level, never internal. */
export type CapabilityBlockedBy =
  | "not_connected"
  | "not_configured"
  | "permission_missing"
  | "needs_reauthorization"
  | "switched_off"
  | "not_built";

export interface CapabilityAnswerItem {
  name: string;
  /** One clean sentence, or absent when the tool's own text is written for a model, not a person. */
  what?: string;
  /** `needs_approval` means it runs only after an explicit confirmation on screen. */
  status: CapabilityAnswerStatus;
  /** A change outside JARVIS always stops for approval; a read does not. */
  changesSomethingOutsideJarvis: boolean;
  /** Present only when it is not ready. */
  blockedBy?: CapabilityBlockedBy;
  /** Why, in plain words. Present only when it is not ready. */
  why?: string;
  /** The next step the person can take, when one exists. */
  nextStep?: string;
  /** The integration behind it, when there is one, and its REAL connection state. */
  integration?: { name: string; connection: string };
}

export interface CapabilityAnswer {
  /** The words this was filtered by, so the answer can say what it looked for. */
  looked: { topic: string | null; status: CapabilityAnswerStatus | null };
  matches: CapabilityAnswerItem[];
  /** How many matched before the list was cut to `matches`. */
  matchCount: number;
  /** Counts of the person's WHOLE report, not of the matches. */
  counts: {
    total: number;
    ready: number;
    needsApproval: number;
    /** ready + needsApproval. Needs-approval items are counted once, here and above. */
    usable: number;
    unavailable: number;
    planned: number;
  };
  /** Integrations that are not connected, with their real state. Always the person's own. */
  notConnected: Array<{ name: string; connection: string; nextStep?: string }>;
  /** Said when the answer cannot be trusted to be complete. Never absent when it is not. */
  caveat: string | null;
}

export const CAPABILITY_ANSWER_MAX_MATCHES = 10;

/** Said in place of any setup step that can only be done on the server. */
export const SERVER_SETUP_STEP = "This has to be set up by your administrator on the server.";

const NO_STATE_CAVEAT =
  "The person's connection state could not be read just now, so nothing here is confirmed. Say that you could not check what is connected; do not say anything is connected, and do not say anything is not connected.";

const BLOCKED_BY: Partial<Record<CapabilityAvailability, CapabilityBlockedBy>> = {
  NOT_CONNECTED: "not_connected",
  NOT_CONFIGURED: "not_configured",
  PERMISSION_MISSING: "permission_missing",
  NEEDS_REAUTH: "needs_reauthorization",
  DISABLED: "switched_off",
  PLANNED: "not_built",
};

/** Generic words that say nothing about WHICH capability is meant. */
const STOP_WORDS: ReadonlySet<string> = new Set([
  "a", "an", "the", "can", "could", "you", "your", "me", "my", "i", "we", "do", "does", "is", "are", "to", "of", "for",
  "in", "on", "with", "what", "which", "who", "how", "need", "needs", "want", "will", "would", "please", "jarvis",
  "tool", "tools", "available", "account", "use", "using", "before", "connect", "connected", "able", "have", "has",
  "there", "any", "all", "and", "or", "about", "kya", "kar", "sakte", "ho", "hai", "mujhe", "mere", "batao", "require",
  "requires", "approval", "approve", "integration", "integrations", "not", "capability", "capabilities", "set", "up",
]);

function stem(word: string): string {
  const w = word.toLowerCase();
  return w.length > 4 && w.endsWith("s") && !w.endsWith("ss") ? w.slice(0, -1) : w;
}

function tokens(text: string): string[] {
  return (text.toLowerCase().match(/[a-z0-9]+/g) ?? []).map(stem);
}

function topicTokens(topic: string): string[] {
  return [...new Set(tokens(topic).filter((t) => t.length >= 2 && !STOP_WORDS.has(t)))];
}

function statusOf(availability: CapabilityAvailability): CapabilityAnswerStatus {
  if (availability === "EXECUTABLE") return "ready";
  if (availability === "REQUIRES_CONFIRMATION") return "needs_approval";
  if (availability === "PLANNED") return "planned";
  return "unavailable";
}

/** A step is kept only if a person can do it. Anything about the server's own setup is replaced. */
function safeStep(text: string | null | undefined, blockedBy: CapabilityBlockedBy | undefined): string | undefined {
  if (blockedBy === "not_configured") return SERVER_SETUP_STEP;
  if (!text) return undefined;
  if (/\b[A-Z][A-Z0-9]*_[A-Z0-9_]+\b/.test(text) || /environment variable|\.env|restart/i.test(text)) return SERVER_SETUP_STEP;
  return maskIdentifiersInText(text);
}

function safeText(text: string | null | undefined): string | undefined {
  if (!text) return undefined;
  if (/\b[A-Z][A-Z0-9]*_[A-Z0-9_]+\b/.test(text)) return SERVER_SETUP_STEP;
  return maskIdentifiersInText(text);
}

/** A registry id, which a person is never shown as a name (`meta.campaign.create`). */
const REGISTRY_ID = /^[a-z][a-z0-9_-]*(\.[A-Za-z0-9_-]+)+$/;
/** A tool id inside prose, or an instruction written for a model. */
const MODEL_TEXT = /\b[a-z]{2,}[a-z0-9_-]*\.[a-z][A-Za-z0-9_-]*(\.[A-Za-z0-9_-]+)*\b|\b(USE THIS|NEVER|ALWAYS|DO NOT|Do NOT)\b/;

function nameOf(label: string): string {
  const clean = label.replace(/\s*\(planned\)\s*$/i, "");
  if (!REGISTRY_ID.test(clean)) return clean;
  const words = clean.split(".").map((w) => w.replace(/([a-z])([A-Z])/g, "$1 $2")).join(" ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}

function whatOf(description: string): string | undefined {
  const first = (description.trim().split(/(?<=[.!?])\s/)[0] ?? "").trim();
  if (first.length < 8 || first.length > 180 || MODEL_TEXT.test(first)) return undefined;
  return maskIdentifiersInText(first);
}

function itemOf(c: CapabilityView, report: CapabilityReport): CapabilityAnswerItem {
  const status = statusOf(c.availability);
  const blockedBy = status === "unavailable" || status === "planned" ? BLOCKED_BY[c.availability] ?? "not_configured" : undefined;
  const integration = c.integration ? report.integrations.find((i) => i.integration === c.integration) : undefined;
  const nextStep = blockedBy ? safeStep(c.requiredAction, blockedBy) : undefined;
  // A step only the server can take means the reason is about the server too: say
  // that, and nothing of the provider's or the deployment's own words.
  const why = blockedBy
    ? nextStep === SERVER_SETUP_STEP
      ? `${integration?.name ?? nameOf(c.label)} has not been set up on this server yet.`
      : safeText(c.reason)
    : undefined;

  const what = whatOf(c.description);
  return {
    name: nameOf(c.label),
    ...(what ? { what } : {}),
    status,
    // A write into JARVIS's own store (`internalWrite`) is not a change outside it.
    changesSomethingOutsideJarvis: c.access === "write" && c.internalWrite !== true,
    ...(blockedBy ? { blockedBy } : {}),
    ...(why ? { why } : {}),
    ...(nextStep ? { nextStep } : {}),
    ...(integration
      ? { integration: { name: integration.name, connection: report.stateUnavailable ? "NOT_CHECKED" : integration.connection } }
      : {}),
  };
}

/**
 * Which capabilities match what the person asked about.
 *
 * Deterministic and small on purpose: a capability matches by the words of its
 * own label, description and integration name (and by an integration alias,
 * so "gmail" reaches the Google integration). A topic of generic words matches
 * everything the status filter allows. No model, no embedding, no guess.
 */
function select(report: CapabilityReport, topic: string | null, status: CapabilityAnswerStatus | null): CapabilityView[] {
  const byStatus = report.capabilities.filter((c) => status === null || statusOf(c.availability) === status);
  const wanted = topic ? topicTokens(topic) : [];
  if (wanted.length === 0) return byStatus;

  const scored = byStatus.map((c) => {
    const integrationName = c.integration ? report.integrations.find((i) => i.integration === c.integration)?.name ?? c.integration : "";
    const haystack = new Set(tokens(`${c.label} ${c.description} ${integrationName} ${c.integration ?? ""}`));
    return { c, score: wanted.filter((token) => haystack.has(token)).length };
  });

  const top = Math.max(0, ...scored.map((s) => s.score));
  if (top === 0) {
    // No capability's own words matched. Only then does an integration ALIAS
    // count ("gmail", "sheets" -> Google): used first, it would make every
    // Google capability match a question about one of them.
    const aliased = byStatus.filter((c) => c.integration !== null && wanted.some((token) => resolveIntegrationAlias(token) === c.integration));
    return aliased;
  }
  // Short questions keep only the best matches; longer ones may miss one word, never most.
  const threshold = wanted.length <= 4 ? top : Math.max(Math.ceil(wanted.length / 2), top - 1);
  return scored.filter((s) => s.score >= threshold).sort((a, b) => b.score - a.score).map((s) => s.c);
}

export function answerCapabilityQuestion(
  report: CapabilityReport,
  query: { topic?: string | null; status?: CapabilityAnswerStatus | null } = {}
): CapabilityAnswer {
  const topic = typeof query.topic === "string" && query.topic.trim().length > 0 ? query.topic.trim().slice(0, 200) : null;
  const status = query.status && (CAPABILITY_ANSWER_STATUSES as readonly string[]).includes(query.status) ? query.status : null;

  const selected = select(report, topic, status);
  const summary = report.summary;

  // Nothing is claimed about connections that were not read.
  const notConnected = (report.stateUnavailable ? [] : report.integrations)
    .filter((i) => i.connection !== "CONNECTED")
    .map((i) => {
      const step = safeStep(i.requiredAction, i.connection === "NOT_CONFIGURED" ? "not_configured" : undefined);
      return { name: i.name, connection: i.connection, ...(step ? { nextStep: step } : {}) };
    });

  // The report says so when it could not read the person's integration state;
  // every integration then defaults to "not connected", which is not a finding.
  const caveat = report.stateUnavailable ? NO_STATE_CAVEAT : null;

  return {
    looked: { topic, status },
    matches: selected.slice(0, CAPABILITY_ANSWER_MAX_MATCHES).map((c) => itemOf(c, report)),
    matchCount: selected.length,
    counts: {
      total: summary.total,
      ready: summary.executable,
      needsApproval: summary.requiresConfirmation,
      usable: summary.executable + summary.requiresConfirmation,
      unavailable: summary.unavailable,
      planned: summary.planned,
    },
    notConnected,
    caveat,
  };
}
