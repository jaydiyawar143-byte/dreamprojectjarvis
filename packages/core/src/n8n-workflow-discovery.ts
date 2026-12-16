// ---------------------------------------------------------------------------
// n8n workflow discovery — the contract, in pure functions.
//
// WHAT THIS IS. The vocabulary every layer shares when it answers "which n8n
// workflows can JARVIS run for this person, and what do they need?": the states
// a discovery can end in, the safe summary of a workflow, the input contract a
// workflow may or may not have, the validation of a payload against one, and
// the deterministic mapping of a request onto the discovered workflows.
//
// WHAT IT IS NOT. It reads nothing, calls nothing and knows nothing about HOW
// an n8n instance is hosted. A customer's own instance and one JARVIS runs for
// them (a later phase) both reach the engine as a `N8nConnectionRef` and the
// same results; nothing here names a URL, a key or a tenant.
//
// THREE THINGS KEPT APART, because merging them is how a model comes to invent
// parameters:
//
//   workflow METADATA       what the workflow is: its name, whether it is active.
//   input CONTRACT          what it needs. Known only when somebody DECLARED it;
//                           n8n does not publish a request schema for a
//                           webhook workflow, and none is ever inferred.
//   execution PAYLOAD       what one run is sent. Only what the person supplied.
//
// NOTHING SECRET IS REPRESENTABLE HERE. A summary has no node list, no
// credential id, no webhook path and no workflow JSON: the type has nowhere to
// put them, so no code path can leak what it cannot carry.
// ---------------------------------------------------------------------------

import { containsSecret } from "./utils/redact-secrets.js";

// ---------------------------------------------------------------------------
// States
// ---------------------------------------------------------------------------

/** Every way a discovery can end. Exactly one; none of them is "an empty list" unless the read succeeded. */
export const N8N_DISCOVERY_STATES = [
  /** No n8n connection is set up on this server. */
  "NOT_CONFIGURED",
  /** Settings are present but incomplete or unusable (a base URL with no scheme, no callback secret). */
  "INVALID_CONFIGURATION",
  /** Set up, and known not to be answering. Workflows are not offered as runnable. */
  "UNAVAILABLE",
  /** The caller may not see this connection's workflows. */
  "PERMISSION_DENIED",
  /** The read itself failed. NOT the same as "there are none". */
  "DISCOVERY_FAILED",
  /** The read succeeded and the caller has no workflows. */
  "NO_WORKFLOWS",
  /** The read succeeded and the caller has workflows. */
  "WORKFLOWS_AVAILABLE",
] as const;

export type N8nDiscoveryState = (typeof N8N_DISCOVERY_STATES)[number];

/** A discovery is a finding about workflows only in these two states. */
export function discoveryReadSucceeded(state: N8nDiscoveryState): state is "NO_WORKFLOWS" | "WORKFLOWS_AVAILABLE" {
  return state === "NO_WORKFLOWS" || state === "WORKFLOWS_AVAILABLE";
}

/**
 * What the person is told for each state. Fixed sentences: no provider error,
 * no URL, no setting name beyond what an operator needs, nothing from n8n.
 */
export const N8N_DISCOVERY_MESSAGES: Readonly<Record<N8nDiscoveryState, string>> = Object.freeze({
  NOT_CONFIGURED: "n8n is not set up on this server, so there are no workflows to run. An administrator has to connect n8n first.",
  INVALID_CONFIGURATION:
    "n8n is set up on this server, but its settings are incomplete or not valid, so no workflow can be run. An administrator has to correct them.",
  UNAVAILABLE:
    "n8n did not answer, or refused the connection, when it was checked just now, so none of its workflows can be run. They are not offered until it works again.",
  PERMISSION_DENIED: "Your account is not allowed to see this n8n connection's workflows.",
  DISCOVERY_FAILED: "The list of your workflows could not be read just now. That does not mean you have none — try again in a moment.",
  NO_WORKFLOWS: "n8n is connected, but no workflow has been registered for your account, so there is nothing to run yet.",
  WORKFLOWS_AVAILABLE: "These are the workflows registered for your account.",
});

// ---------------------------------------------------------------------------
// The connection, as the engine sees it
// ---------------------------------------------------------------------------

/**
 * Whose n8n this is. The engine is the same for both; only how the connection
 * comes to exist differs.
 *
 *   customer_owned   the customer connected an instance they run themselves.
 *   managed          JARVIS provisions and runs the instance for them (not built).
 */
export type N8nConnectionKind = "customer_owned" | "managed";

export interface N8nConnectionRef {
  kind: N8nConnectionKind;
  /**
   * An opaque, stable label for logs and audit — never a URL, a host or a key.
   * A hosted connection supplies its own; the deployment's one connection uses
   * a fixed one.
   */
  ref: string;
}

// ---------------------------------------------------------------------------
// The input contract
// ---------------------------------------------------------------------------

export const N8N_INPUT_FIELD_TYPES = ["string", "number", "boolean", "object", "array"] as const;
export type N8nInputFieldType = (typeof N8N_INPUT_FIELD_TYPES)[number];

export const N8N_CONTRACT_VERSION = 1;
export const N8N_CONTRACT_MAX_FIELDS = 50;
/** The serialized size of a declared contract. */
export const N8N_CONTRACT_MAX_BYTES = 8 * 1024;
export const N8N_FIELD_DESCRIPTION_MAX = 200;
/** A workflow's own description. */
export const N8N_DESCRIPTION_MAX = 500;
/** What a payload under a declared contract may be. The byte bound is the trigger's own. */
export const N8N_PAYLOAD_MAX_DEPTH = 6;
export const N8N_PAYLOAD_MAX_BYTES = 64 * 1024;

export interface N8nInputField {
  name: string;
  type: N8nInputFieldType;
  required: boolean;
  /** One short line, written by whoever declared the contract. Never generated. */
  description?: string;
  /** string only. */
  minLength?: number;
  maxLength?: number;
  /** string or number only: the allowed values. */
  enum?: readonly (string | number)[];
  /** number only. */
  minimum?: number;
  maximum?: number;
  integer?: boolean;
  /** array only. */
  minItems?: number;
  maxItems?: number;
}

/**
 * What a workflow needs, or the plain statement that nobody knows.
 *
 * `unknown` is the honest default and the usual case: n8n gives a webhook
 * workflow no machine-readable request schema. A `declared` contract is
 * something a person or a hosting layer wrote down, and is enforced exactly.
 * It is CLOSED unless it says `allowAdditionalFields: true`.
 */
export type N8nInputContract =
  | { source: "unknown" }
  | { source: "declared"; version?: typeof N8N_CONTRACT_VERSION; allowAdditionalFields?: boolean; fields: readonly N8nInputField[] };

export const UNKNOWN_INPUT_CONTRACT: N8nInputContract = Object.freeze({ source: "unknown" as const });

/** What to say about a contract nobody declared. Never a guess at its fields. */
export const UNKNOWN_CONTRACT_NOTE =
  "n8n publishes no request schema for this workflow and none has been declared, so what it expects is not known. Ask the user what to send, send only the fields they gave, and do not add or rename any.";

const FIELD_NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

/** Names the transport writes into every body itself, and names that are not data. */
const RESERVED_FIELD_NAMES: ReadonlySet<string> = new Set(["jarvisExecutionId", "jarvisTraceId", "constructor", "prototype"]);

const COMMON_FIELD_KEYS = ["name", "type", "required", "description"];
const FIELD_KEYS_BY_TYPE: Readonly<Record<N8nInputFieldType, readonly string[]>> = {
  string: ["minLength", "maxLength", "enum"],
  number: ["minimum", "maximum", "integer", "enum"],
  boolean: [],
  object: [],
  array: ["minItems", "maxItems"],
};

/** Free text somebody wrote about a workflow: no secret, no link, no control character. */
function isStorableText(text: string): boolean {
  // Tabs and line breaks are text; every other control character is not.
  return !/[\p{Cc}\u2028\u2029]/u.test(text.replace(/[\t\n\r]/g, "")) && !text.includes("://") && !containsSecret(text);
}

const isPlainObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

const isCount = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value) && value >= 0;

const isOrdered = (low: unknown, high: unknown): boolean => low === undefined || high === undefined || (low as number) <= (high as number);

function parseField(raw: unknown): N8nInputField | null {
  if (!isPlainObject(raw)) return null;
  const { name, type, required, description } = raw;
  if (typeof name !== "string" || !FIELD_NAME.test(name) || RESERVED_FIELD_NAMES.has(name)) return null;
  if (!N8N_INPUT_FIELD_TYPES.includes(type as N8nInputFieldType) || typeof required !== "boolean") return null;
  const allowed = new Set([...COMMON_FIELD_KEYS, ...FIELD_KEYS_BY_TYPE[type as N8nInputFieldType]]);
  if (Object.keys(raw).some((key) => !allowed.has(key))) return null;
  if (description !== undefined && (typeof description !== "string" || description.length > N8N_FIELD_DESCRIPTION_MAX || !isStorableText(description))) return null;

  for (const key of ["minLength", "maxLength", "minItems", "maxItems"]) {
    if (raw[key] !== undefined && !isCount(raw[key])) return null;
  }
  for (const key of ["minimum", "maximum"]) {
    if (raw[key] !== undefined && !Number.isFinite(raw[key])) return null;
  }
  if (raw.integer !== undefined && typeof raw.integer !== "boolean") return null;
  if (!isOrdered(raw.minLength, raw.maxLength) || !isOrdered(raw.minimum, raw.maximum) || !isOrdered(raw.minItems, raw.maxItems)) return null;
  if (raw.enum !== undefined) {
    const values = raw.enum;
    if (!Array.isArray(values) || values.length === 0 || values.length > 50) return null;
    const fits = (v: unknown) =>
      type === "string" ? typeof v === "string" && v.length <= N8N_FIELD_DESCRIPTION_MAX && isStorableText(v) : typeof v === "number" && Number.isFinite(v);
    if (!values.every(fits)) return null;
  }
  return { ...raw } as unknown as N8nInputField;
}

/** A declared contract that is well formed, or null. Anything else is not a contract. */
export function parseInputContract(value: unknown): N8nInputContract | null {
  if (!isPlainObject(value)) return null;
  if (value.source === "unknown") return UNKNOWN_INPUT_CONTRACT;
  if (value.source !== "declared" || !Array.isArray(value.fields) || value.fields.length > N8N_CONTRACT_MAX_FIELDS) return null;
  if (Object.keys(value).some((key) => !["source", "version", "allowAdditionalFields", "fields"].includes(key))) return null;
  if (value.version !== undefined && value.version !== N8N_CONTRACT_VERSION) return null;
  if (value.allowAdditionalFields !== undefined && typeof value.allowAdditionalFields !== "boolean") return null;

  const seen = new Set<string>();
  const fields: N8nInputField[] = [];
  for (const raw of value.fields as unknown[]) {
    const field = parseField(raw);
    if (!field || seen.has(field.name)) return null;
    seen.add(field.name);
    fields.push(field);
  }
  const contract: N8nInputContract = {
    source: "declared",
    ...(value.version !== undefined ? { version: N8N_CONTRACT_VERSION } : {}),
    ...(typeof value.allowAdditionalFields === "boolean" ? { allowAdditionalFields: value.allowAdditionalFields } : {}),
    fields,
  };
  return JSON.stringify(contract).length > N8N_CONTRACT_MAX_BYTES ? null : contract;
}

// ---------------------------------------------------------------------------
// A change to a workflow's metadata
// ---------------------------------------------------------------------------

/** What may be stored about a workflow. A key that is absent is left as it is; null clears it. */
export interface N8nWorkflowMetadataPatch {
  description?: string | null;
  inputContract?: N8nInputContract | null;
}

export type N8nWorkflowMetadataParse = { ok: true; patch: N8nWorkflowMetadataPatch } | { ok: false; message: string };

/** The one place a metadata change is accepted. Its refusals are fixed sentences: nothing sent is repeated. */
export function parseWorkflowMetadataPatch(input: unknown): N8nWorkflowMetadataParse {
  const refuse = (message: string): N8nWorkflowMetadataParse => ({ ok: false, message });
  const only = "Name a description, an inputContract, or both, and nothing else.";
  if (!isPlainObject(input)) return refuse(only);
  const keys = Object.keys(input);
  if (keys.length === 0 || keys.some((key) => key !== "description" && key !== "inputContract")) return refuse(only);

  const patch: N8nWorkflowMetadataPatch = {};
  if ("description" in input) {
    const raw = input.description;
    if (raw !== null && typeof raw !== "string") return refuse("The description must be text, or null to clear it.");
    const text = typeof raw === "string" ? raw.trim() : "";
    if (text.length > N8N_DESCRIPTION_MAX) return refuse(`The description must be at most ${N8N_DESCRIPTION_MAX} characters.`);
    if (!isStorableText(text)) return refuse("The description must not contain a password, key, token, link or control character.");
    patch.description = text === "" ? null : text;
  }
  if ("inputContract" in input) {
    const raw = input.inputContract;
    const contract = raw === null ? UNKNOWN_INPUT_CONTRACT : parseInputContract(raw);
    if (!contract) return refuse("The input contract is not valid: check its field names, types, constraints and size.");
    patch.inputContract = contract.source === "unknown" ? null : contract;
  }
  return { ok: true, patch };
}

// ---------------------------------------------------------------------------
// A payload against a contract
// ---------------------------------------------------------------------------

export type ContractCheck = { ok: true } | { ok: false; issues: string[] };

/** A field NAME the model sent, made safe to show: short, and nothing but name characters. */
function shownName(name: string): string {
  return /^[A-Za-z0-9_.-]{1,40}$/.test(name) ? name : "(unrecognised field)";
}

const MAX_ISSUES = 20;

function nestedDeeperThan(value: unknown, depth: number): boolean {
  if (typeof value !== "object" || value === null) return false;
  if (depth === 0) return true;
  return Object.values(value).some((child) => nestedDeeperThan(child, depth - 1));
}

/** A payload's own field, never one it merely inherits. */
function own(payload: Record<string, unknown>, name: string): unknown {
  return Object.prototype.hasOwnProperty.call(payload, name) ? payload[name] : undefined;
}

const isAbsent = (value: unknown): boolean => value === undefined || value === null || value === "";

/** The one thing wrong with a present value, in words that name the field and never the value. */
function fieldIssue(field: N8nInputField, value: unknown): string | null {
  const named = `field "${field.name}"`;
  const typed =
    field.type === "array"
      ? Array.isArray(value)
      : field.type === "object"
        ? isPlainObject(value)
        : typeof value === field.type && (field.type !== "number" || Number.isFinite(value as number));
  if (!typed) return `${named} must be ${field.type === "object" || field.type === "array" ? "an" : "a"} ${field.type}`;
  if (field.enum && !field.enum.includes(value as string | number)) return `${named} is not one of the allowed values`;
  if (typeof value === "string") {
    if (field.minLength !== undefined && value.length < field.minLength) return `${named} is shorter than allowed`;
    if (field.maxLength !== undefined && value.length > field.maxLength) return `${named} is longer than allowed`;
  }
  if (typeof value === "number") {
    if (field.integer && !Number.isInteger(value)) return `${named} must be a whole number`;
    if ((field.minimum !== undefined && value < field.minimum) || (field.maximum !== undefined && value > field.maximum)) {
      return `${named} is outside the allowed range`;
    }
  }
  if (Array.isArray(value)) {
    if ((field.minItems !== undefined && value.length < field.minItems) || (field.maxItems !== undefined && value.length > field.maxItems)) {
      return `${named} has too many or too few items`;
    }
  }
  return null;
}

/**
 * Checks a payload against a contract. Issues name FIELDS only — never a value,
 * since a value may be anything the person typed.
 *
 * For an `unknown` contract there is nothing to check against and the payload
 * passes: JARVIS does not invent a schema to refuse it with, and a pass here
 * says nothing about whether the workflow will accept it. The payload is still
 * held to the size and shape rules every trigger already has.
 */
export function validatePayloadAgainstContract(contract: N8nInputContract, payload: Record<string, unknown>): ContractCheck {
  if (contract.source !== "declared") return { ok: true };

  // Bounds first, so nothing walks an unbounded value.
  if (nestedDeeperThan(payload, N8N_PAYLOAD_MAX_DEPTH)) return { ok: false, issues: ["the payload is nested too deeply"] };
  if ((JSON.stringify(payload) ?? "").length > N8N_PAYLOAD_MAX_BYTES) return { ok: false, issues: ["the payload is too large"] };

  const issues: string[] = [];
  const known = new Set(contract.fields.map((f) => f.name));

  if (contract.allowAdditionalFields !== true) {
    for (const name of Object.keys(payload)) {
      if (!known.has(name)) issues.push(`unexpected field "${shownName(name)}"`);
    }
  }
  for (const field of contract.fields) {
    const value = own(payload, field.name);
    if (isAbsent(value)) {
      if (field.required) issues.push(`missing required field "${field.name}"`);
      continue;
    }
    const issue = fieldIssue(field, value);
    if (issue) issues.push(issue);
  }
  return issues.length === 0 ? { ok: true } : { ok: false, issues: issues.slice(0, MAX_ISSUES) };
}

/** The required fields a payload does not yet supply, for a request to ask about. Empty for an unknown contract. */
export function missingRequiredInputs(contract: N8nInputContract, payload: Record<string, unknown>): string[] {
  if (contract.source !== "declared") return [];
  return contract.fields.filter((f) => f.required && isAbsent(own(payload, f.name))).map((f) => f.name);
}

// ---------------------------------------------------------------------------
// The safe summary of a workflow
// ---------------------------------------------------------------------------

/** The most workflows one discovery returns. A larger list is reported as truncated, never silently cut. */
export const N8N_DISCOVERY_MAX = 50;

export interface N8nWorkflowSummary {
  /** JARVIS's own id for the registered workflow: what `n8n.trigger` takes. Not an n8n id, not a path. */
  workflowId: string;
  name: string;
  active: boolean;
  /** Only when someone supplied one. Never generated, never inferred from the name. */
  description: string | null;
  /** How a run is started. A registered workflow is reached through a webhook, so this is `webhook`. */
  trigger: "webhook";
  inputs: N8nInputContract;
  /** Phase B.2 — a fixed sentence when what is on record needs an owner or admin to look at it. */
  review?: string;
  /** Phase B.2 — false when `review` means a run would be refused. */
  runnable?: boolean;
}

/** Phase B.2 — what a listing says about a workflow that needs review. */
export const N8N_REVIEW_NOTES = Object.freeze({
  workflowChanged: "This workflow changed in n8n since it was approved. An owner or admin has to approve it again before it can run.",
  contractOutdated: "Its declared inputs were written for an earlier version. An owner or admin has to confirm them before it can run.",
  descriptionOutdated: "Its description was written for an earlier version and is not shown.",
});

/** Phase B.2 — rows not bound to the current connection are counted, never listed. */
export const N8N_REAPPROVAL_NOTE =
  "Some registered workflows are not linked to the current n8n connection. An owner or admin has to approve them again from the Automation Library.";

export type N8nDiscoveryResult =
  | {
      state: Exclude<N8nDiscoveryState, "NO_WORKFLOWS" | "WORKFLOWS_AVAILABLE">;
      connection: N8nConnectionRef;
      message: string;
    }
  | {
      state: "NO_WORKFLOWS";
      connection: N8nConnectionRef;
      message: string;
      workflows: [];
      total: 0;
      truncated: false;
      canExecute?: boolean;
      needsReapproval?: number;
    }
  | {
      state: "WORKFLOWS_AVAILABLE";
      connection: N8nConnectionRef;
      message: string;
      workflows: N8nWorkflowSummary[];
      /** How many the caller has in all, which may exceed `workflows.length`. */
      total: number;
      truncated: boolean;
      /** Whether this caller may ask to run them. Seeing them does not grant it. */
      canExecute?: boolean;
      /** Phase B.2 — how many of the caller's rows are bound to no, or another, connection. */
      needsReapproval?: number;
    };

// ---------------------------------------------------------------------------
// Mapping a request onto discovered workflows
// ---------------------------------------------------------------------------

export type N8nMappingOutcome =
  /** One workflow clearly fits. Still confirm with the person unless they named it. */
  | "match"
  /** More than one fits about equally. Ask the person to choose. */
  | "ambiguous"
  /** Nothing registered fits. Say so. */
  | "none"
  /** Something fits, but it is inactive and cannot be run. Say so. */
  | "inactive_only";

export interface N8nMappingCandidate {
  workflowId: string;
  name: string;
  active: boolean;
  /**
   * A word-overlap weight, not a confidence: a shared word counts 3 in the
   * name, 2 in the description, 1 only in a declared input field.
   */
  score: number;
  /** The shared words themselves — what the match rests on, nothing else. */
  sharedWords: string[];
}

export interface N8nMapping {
  outcome: N8nMappingOutcome;
  candidates: N8nMappingCandidate[];
}

const STOP_WORDS: ReadonlySet<string> = new Set([
  "a", "an", "the", "and", "or", "to", "of", "for", "in", "on", "at", "my", "me", "i", "we", "our", "you", "your", "it", "is", "are", "be",
  "please", "can", "could", "would", "will", "do", "does", "run", "start", "trigger", "execute", "launch", "workflow", "workflows",
  "automation", "automations", "n8n", "now", "today", "karo", "kar", "do", "chalao", "mera", "meri", "ka", "ki", "ko", "se", "ek",
]);

function words(text: string): string[] {
  return [...new Set((text.toLowerCase().match(/[a-z0-9]+/g) ?? []).map((w) => (w.length > 3 && w.endsWith("s") && !w.endsWith("ss") ? w.slice(0, -1) : w)).filter((w) => w.length >= 2 && !STOP_WORDS.has(w)))];
}

/** The words of a declared contract: field names split into words, and their descriptions. */
function contractWords(contract: N8nInputContract): string[] {
  if (contract.source !== "declared") return [];
  return words(contract.fields.map((f) => `${f.name.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/_/g, " ")} ${f.description ?? ""}`).join(" "));
}

/** How far ahead the best candidate must be: more than one input-field word. */
const MATERIAL_MARGIN = 2;

/**
 * Maps a request onto the workflows that were actually discovered. Pure and
 * deterministic word overlap — not semantic understanding. It compares the
 * request's words with each workflow's name, description and declared input
 * fields, and nothing else. It cannot name a workflow that is not in the list it
 * is given, and it says "none" rather than reaching for a near miss.
 *
 * A match is a SUGGESTION for the person to confirm: the only active candidate,
 * or one at least `MATERIAL_MARGIN` ahead of the next. A workflow whose whole
 * name the request contains is put far ahead. Anything closer is ambiguous.
 */
export function mapRequestToWorkflows(workflows: readonly N8nWorkflowSummary[], request: string, max = 5): N8nMapping {
  const wanted = words(request);
  if (wanted.length === 0) return { outcome: "none", candidates: [] };
  const requestLower = request.toLowerCase();

  const scored: N8nMappingCandidate[] = [];
  for (const w of workflows) {
    const inName = new Set(words(w.name));
    const inDescription = new Set(words(w.description ?? ""));
    const inFields = new Set(contractWords(w.inputs));
    let score = 0;
    const shared: string[] = [];
    for (const word of wanted) {
      const weight = inName.has(word) ? 3 : inDescription.has(word) ? 2 : inFields.has(word) ? 1 : 0;
      if (weight === 0) continue;
      score += weight;
      shared.push(word);
    }
    const whole = w.name.trim().length >= 3 && requestLower.includes(w.name.trim().toLowerCase());
    if (shared.length === 0 && !whole) continue;
    scored.push({ workflowId: w.workflowId, name: w.name, active: w.active, score: whole ? Math.max(score, 1) + 100 : score, sharedWords: shared });
  }
  scored.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name) || a.workflowId.localeCompare(b.workflowId));

  if (scored.length === 0) return { outcome: "none", candidates: [] };
  const candidates = scored.slice(0, max);
  const active = scored.filter((c) => c.active);
  if (active.length === 0) return { outcome: "inactive_only", candidates };

  const [best, second] = active;
  if (!second || best!.score - second.score >= MATERIAL_MARGIN) return { outcome: "match", candidates };
  return { outcome: "ambiguous", candidates };
}
