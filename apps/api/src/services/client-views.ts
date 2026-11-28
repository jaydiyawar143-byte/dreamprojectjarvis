// ---------------------------------------------------------------------------
// Phase 19.1 audit C1 — what a client may be told about an approval or a
// pending action.
//
// An approval row stores the exact parameters a person approved, because the
// executor must run those. That does not make them safe to return: a browser
// approval carries typed text and nested form values, and a pending action
// carries the same. The API therefore projects the row through an ALLOWLIST.
//
// Two things stay client-visible because a person needs them to decide:
//
//   • the server-generated summary (`buildApprovalSummary`) — already
//     value-free for browser actions;
//   • for a Google write, the reviewed plan — recipients, field labels and the
//     text that will be sent. GoogleWritePlanDetail renders exactly this.
//
// Everything else is gone. `paramsHash` stays: it is a SHA-256 binding, not a
// credential and not reversible, and the approval page displays it as the
// binding it is.
// ---------------------------------------------------------------------------

import {
  MARKETING_TOOL_IDS,
  isComputerControlAction,
  isGoogleWriteAction,
  isSafeToSurface,
  classifyToolFailure,
  type Approval,
  type PendingAction,
} from "@jarvis/core";

export interface ClientWritePlanTarget {
  kind?: string;
  id?: string;
  label?: string;
  location?: string;
}

export interface ClientWritePlanField {
  label?: string;
  before?: string;
  after?: string;
}

export interface ClientWritePlanRisk {
  level?: string;
  irreversible?: boolean;
  outwardFacing?: boolean;
  requiresStrongConfirmation?: boolean;
  consequence?: string;
}

/**
 * The reviewed Google write plan, reduced to the fields the approval page
 * renders. Never the raw `params` object, so a future field added to a plan
 * does not silently become API output.
 */
export interface ClientWritePlan {
  action?: string;
  target?: ClientWritePlanTarget;
  recipients?: string[];
  fields?: ClientWritePlanField[];
  risk?: ClientWritePlanRisk;
  requiredScopes?: string[];
  expiresAt?: string;
  requestId?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function texts(value: unknown, limit: number): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out = value.filter((entry): entry is string => typeof entry === "string").slice(0, limit);
  return out.length > 0 ? out : undefined;
}

function projectTarget(value: unknown): ClientWritePlanTarget | undefined {
  if (!isRecord(value)) return undefined;
  const target: ClientWritePlanTarget = {};
  const kind = text(value.kind);
  const id = text(value.id);
  const label = text(value.label);
  const location = text(value.location);
  if (kind) target.kind = kind;
  if (id) target.id = id;
  if (label) target.label = label;
  if (location) target.location = location;
  return Object.keys(target).length > 0 ? target : undefined;
}

function projectFields(value: unknown): ClientWritePlanField[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const fields: ClientWritePlanField[] = [];
  for (const entry of value.slice(0, 100)) {
    if (!isRecord(entry)) continue;
    const field: ClientWritePlanField = {};
    const label = text(entry.label);
    const before = text(entry.before);
    const after = text(entry.after);
    if (label) field.label = label;
    if (before) field.before = before;
    if (after) field.after = after;
    if (Object.keys(field).length > 0) fields.push(field);
  }
  return fields.length > 0 ? fields : undefined;
}

function projectRisk(value: unknown): ClientWritePlanRisk | undefined {
  if (!isRecord(value)) return undefined;
  const risk: ClientWritePlanRisk = {};
  const level = text(value.level);
  if (level) risk.level = level;
  for (const key of [
    "irreversible",
    "outwardFacing",
    "requiresStrongConfirmation",
  ] as const) {
    if (typeof value[key] === "boolean") risk[key] = value[key];
  }
  const consequence = text(value.consequence);
  if (consequence) risk.consequence = consequence;
  return Object.keys(risk).length > 0 ? risk : undefined;
}

/**
 * The reviewed plan for a Google write, or nothing. A non-Google approval has
 * no plan to show, and its raw parameters are never returned.
 */
export function clientWritePlan(toolId: string, params: unknown): ClientWritePlan | undefined {
  if (!isGoogleWriteAction(toolId) || !isRecord(params)) return undefined;

  const plan: ClientWritePlan = {};
  const action = text(params.action);
  const target = projectTarget(params.target);
  const recipients = texts(params.recipients, 100);
  const fields = projectFields(params.fields);
  const risk = projectRisk(params.risk);
  const requiredScopes = texts(params.requiredScopes, 50);
  const expiresAt = text(params.expiresAt);
  const requestId = text(params.requestId);

  if (action) plan.action = action;
  if (target) plan.target = target;
  if (recipients) plan.recipients = recipients;
  if (fields) plan.fields = fields;
  if (risk) plan.risk = risk;
  if (requiredScopes) plan.requiredScopes = requiredScopes;
  if (expiresAt) plan.expiresAt = expiresAt;
  if (requestId) plan.requestId = requestId;
  return plan;
}

/** An approval row minus its raw parameters, plus the displayable plan. */
export function clientApproval(
  approval: Approval
): Omit<Approval, "params" | "tenantId" | "decidedById" | "binding"> & { plan?: ClientWritePlan } {
  // A3 — `binding` holds a hash of the webhook path: it stays on the server.
  const { params, tenantId: _tenantId, decidedById: _decidedById, binding: _binding, ...rest } = approval;
  const plan = clientWritePlan(approval.toolId, params);
  return { ...rest, ...(plan ? { plan } : {}) };
}

/**
 * Pending-action preview fields the dashboard renders. They are ordinary
 * campaign facts — a name, an objective, a budget, a status, an id — and carry
 * no typed browser value. A browser/desktop action gets no preview at all.
 */
const SAFE_PENDING_SCALARS = ["name", "objective", "dailyBudget", "status", "campaignId"] as const;
const SAFE_PROPOSAL_FIELDS = ["name", "objective", "daily_budget", "status"] as const;

function pendingPreview(toolId: string, params: Record<string, unknown>): Record<string, unknown> {
  // A browser action's parameters ARE the sensitive payload: typed text, a
  // selected value, nested submitted fields. Never project any of it, even a
  // key whose name happens to look safe.
  if (isComputerControlAction(toolId)) return {};
  // A3 — an n8n run is shown from the server's `n8nRun` only: its parameters
  // are the model's, and a `name` among them is not the workflow's.
  if (toolId === "n8n.trigger") return {};

  if (toolId === MARKETING_TOOL_IDS.contentPublish) {
    const out: Record<string, unknown> = {};
    const allowed = ["contentId", "targetId", "targetName", "message", "link", "earlierAttempt"];
    for (const key of allowed) {
      const value = params[key];
      if (typeof value === "string") out[key] = value;
    }
    return out;
  }

  const out: Record<string, unknown> = {};
  for (const key of SAFE_PENDING_SCALARS) {
    if (params[key] !== undefined) out[key] = params[key];
  }
  if (isRecord(params.proposal)) {
    const proposal: Record<string, unknown> = {};
    for (const key of SAFE_PROPOSAL_FIELDS) {
      if (params.proposal[key] !== undefined) proposal[key] = params.proposal[key];
    }
    if (Object.keys(proposal).length > 0) out.proposal = proposal;
  }
  // Memory commands carry ids/versions/scope; non-sensitive and needed by
  // existing pending-action flows and tests.
  for (const key of ["memoryId", "memoryIds", "version", "versions", "sourceMessageId", "scope"]) {
    if (params[key] !== undefined) out[key] = params[key];
  }
  return out;
}

export type ClientPendingAction = Omit<PendingAction, "params"> & {
  params: Record<string, unknown>;
};

/**
 * A pending action with a safe preview. The id, tool, state, approval id and
 * expiry are unchanged, so confirm/reject/modify keep working; only the raw
 * parameters are reduced.
 */
export function clientPendingAction(pending: PendingAction): ClientPendingAction {
  return { ...pending, params: pendingPreview(pending.toolId, pending.params) };
}

/**
 * The fields of a pending action a chat client may see, by name. What the card
 * needs to identify, explain and answer it — never anything else, so a field
 * added to the orchestrator's copy later does not silently become output.
 */
const CHAT_PENDING_ACTION_FIELDS = [
  "id",
  "toolId",
  "action",
  "riskLevel",
  "state",
  "approvalId",
  "expiresAt",
  "summary",
  "needsIndependentApproval",
] as const;

/**
 * Phase 19.1 (C1, the chat path) — a pending action as it rides chat
 * metadata: the orchestrator's presentation copy, or one stored in a message
 * before this projection existed. An allowlist of fields plus the same preview
 * `clientPendingAction` gives. A malformed one keeps no parameters at all.
 *
 * Execution never reads this copy: a confirmation runs the pending-action row,
 * whose parameters stay server-side.
 */
export function clientPendingActionRecord(value: unknown): Record<string, unknown> | undefined {
  if (!isRecord(value)) return undefined;
  const out: Record<string, unknown> = {};
  for (const key of CHAT_PENDING_ACTION_FIELDS) {
    if (value[key] !== undefined) out[key] = value[key];
  }
  const toolId = typeof value.toolId === "string" ? value.toolId : null;
  const run = toolId === "n8n.trigger" && isRecord(value.n8nRun) ? value.n8nRun : null;
  if (run) {
    const { workflowName, workflowId, version, connection, payloadFields } = run;
    out.n8nRun = { workflowName, workflowId, version, connection, payloadFields };
  }
  out.params = toolId && isRecord(value.params) ? pendingPreview(toolId, value.params) : {};
  return out;
}

/**
 * A message's metadata as a client may see it, and as the chat route stores
 * it. Only the pending action is reduced — at the top level, and inside
 * `model`, where the chat route keeps the orchestrator's whole metadata.
 * Everything else (trace id, surface, tool summary, task id) is unchanged.
 */
export function clientMessageMetadata<T>(metadata: T): T {
  if (!isRecord(metadata)) return metadata;
  let out: Record<string, unknown> | null = null;
  const copy = () => (out ??= { ...metadata });
  if (metadata.pendingAction !== undefined) {
    copy().pendingAction = clientPendingActionRecord(metadata.pendingAction);
  }
  const model = metadata.model;
  if (isRecord(model) && model.pendingAction !== undefined) {
    copy().model = { ...model, pendingAction: clientPendingActionRecord(model.pendingAction) };
  }
  return (out ?? metadata) as T;
}

// ---------------------------------------------------------------------------
// UEE-4.2A.1 — what a client may be told about the result of an approved action.
//
// `executionResult` used to be the executor's result as it came: the tool's own
// `error` (which a provider's words can reach), its whole `data`, and any
// metadata. The Confirm button needs three things from it — whether it ran, the
// tool's reason when it did not, and the one sentence a desktop action says —
// and the report beside it says what to believe. So the client gets exactly
// those, projected through an allowlist:
//
//   • `status`, as before;
//   • `error`, only when it reads as a sentence written for a person
//     (`isSafeToSurface`); anything else is replaced by the classifier's fixed
//     wording, never by what the provider said;
//   • `result.success` (a boolean), `result.error` likewise, and in `result.data`
//     only the few primitive fields clients read: `message`, `outcome`, `status`
//     and `verified`. A payload, an id, a list, a nested object never go out.
//
// The executor's own result is untouched and still what the server acts on.
// ---------------------------------------------------------------------------

/** Fields of a tool's `data` a client may read, and the shape each must have. */
const CLIENT_RESULT_DATA_FIELDS: Record<string, (value: unknown) => boolean> = {
  message: (value) => typeof value === "string" && isSafeToSurface(value),
  outcome: (value) => typeof value === "string" && /^[A-Za-z_-]{1,40}$/.test(value),
  status: (value) => typeof value === "string" && /^[A-Za-z_]{1,40}$/.test(value),
  verified: (value) => typeof value === "boolean",
};

/** A tool's error as a client may read it: its own sentence if it is safe prose, else fixed wording. */
export function clientSafeErrorText(value: unknown, toolId?: string): string | undefined {
  if (typeof value !== "string" || value.trim().length === 0) return undefined;
  return isSafeToSurface(value) ? value.trim() : classifyToolFailure(value, toolId).message;
}

export interface ClientExecutionResult {
  status: string;
  error?: string;
  result?: { success?: boolean; error?: string; data?: Record<string, string | boolean> };
}

export function clientExecutionResult(
  execution: { status?: unknown; error?: unknown; result?: unknown } | null | undefined,
  toolId?: string
): ClientExecutionResult {
  const out: ClientExecutionResult = { status: typeof execution?.status === "string" ? execution.status : "unknown" };
  const error = clientSafeErrorText(execution?.error, toolId);
  if (error) out.error = error;

  const result = isRecord(execution?.result) ? execution.result : null;
  if (result) {
    const projected: NonNullable<ClientExecutionResult["result"]> = {};
    if (typeof result.success === "boolean") projected.success = result.success;
    const resultError = clientSafeErrorText(result.error, toolId);
    if (resultError) projected.error = resultError;
    if (isRecord(result.data)) {
      const data: Record<string, string | boolean> = {};
      for (const [key, accepts] of Object.entries(CLIENT_RESULT_DATA_FIELDS)) {
        const value = result.data[key];
        if (accepts(value)) data[key] = value as string | boolean;
      }
      if (Object.keys(data).length > 0) projected.data = data;
    }
    out.result = projected;
  }
  return out;
}
