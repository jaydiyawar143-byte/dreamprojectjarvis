// ---------------------------------------------------------------------------
// A3 — WHERE an n8n.trigger approval points.
//
// An approval's `paramsHash` binds only what was asked for: a JARVIS workflow
// id and a payload. The row behind that id can change afterwards (another
// webhook, another version, another instance). This is the rest of what a
// person approved, read from their own row BY THE SERVER when the approval is
// created, and compared with the row again before anything is sent. Pure.
//
// The webhook path is the address of a live endpoint, so only its hash is kept.
// `workflowName` is for the person reading; renaming is not another destination.
// ---------------------------------------------------------------------------

import { z } from "zod";
import { computeParamsHash } from "./utils/params-hash.js";

export const N8N_TRIGGER_TOOL_ID = "n8n.trigger";

/**
 * A waiting n8n run is the only thing waiting in its conversation: nothing is
 * set up beside it, and it is not set up beside anything. The approval store
 * refuses with this. `run`: a workflow run is already waiting. `other`:
 * something else is, so no run was set up.
 */
export class N8nApprovalAlreadyWaitingError extends Error {
  constructor(readonly waiting: "run" | "other" = "run") {
    super(
      waiting === "run"
        ? "A workflow run is already waiting for you in this conversation, so nothing else was set up. Resolve it first, with Confirm or Reject on its card."
        : "Something else is already waiting for your answer in this conversation, so no workflow run was set up. Answer that first."
    );
    this.name = "N8nApprovalAlreadyWaitingError";
  }
}

export const N8nApprovalBindingSchema = z.object({
  workflowId: z.string(),
  workflowName: z.string(),
  /** With `instanceKey`, the connection. Null: the row is bound to none. */
  tenantId: z.string().nullable(),
  instanceKey: z.string().nullable(),
  versionId: z.string().nullable(),
  destinationHash: z.string(),
});

export type N8nApprovalBinding = z.infer<typeof N8nApprovalBindingSchema>;

export function n8nApprovalBinding(workflow: {
  id: string;
  name: string;
  webhookPath: string;
  tenantId?: string | null;
  instanceKey?: string | null;
  libraryVersionId?: string | null;
}): N8nApprovalBinding {
  return {
    workflowId: workflow.id,
    workflowName: workflow.name,
    tenantId: workflow.tenantId ?? null,
    instanceKey: workflow.instanceKey ?? null,
    versionId: workflow.libraryVersionId ?? null,
    destinationHash: computeParamsHash({ webhookPath: workflow.webhookPath }),
  };
}

export function sameN8nDestination(approved: N8nApprovalBinding, current: N8nApprovalBinding): boolean {
  return (
    approved.workflowId === current.workflowId &&
    approved.tenantId === current.tenantId &&
    approved.instanceKey === current.instanceKey &&
    approved.versionId === current.versionId &&
    approved.destinationHash === current.destinationHash
  );
}

/** What a person is shown of an approved run: the server's record, no path or hash. */
export interface N8nApprovedRun {
  workflowName: string;
  workflowId: string;
  version: string;
  connection: string;
  /** Names only, never values. */
  payloadFields: string[];
}

/**
 * Names are whatever n8n, its author or a model wrote: no links, and nothing
 * that could start a new line or reorder the text around it.
 */
function shown(text: string, max: number): string {
  return text
    // eslint-disable-next-line no-control-regex -- removing control characters is the point
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u200e\u200f\u202a-\u202e\u2066-\u2069]+/g, " ")
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, "[link]")
    .slice(0, max);
}

export function n8nApprovedRun(binding: N8nApprovalBinding, params: Record<string, unknown>): N8nApprovedRun {
  const payload = params.payload && typeof params.payload === "object" ? Object.keys(params.payload) : [];
  const fields = payload.slice(0, 20).map((key) => shown(key, 60));
  return {
    workflowName: shown(binding.workflowName, 120),
    workflowId: shown(binding.workflowId, 80),
    version: binding.versionId ? shown(binding.versionId, 80) : "not recorded",
    connection: binding.instanceKey ? binding.instanceKey.slice(0, 12) : "not recorded",
    payloadFields: payload.length > 20 ? [...fields, "…"] : fields,
  };
}

export function n8nApprovedRunLines(run: N8nApprovedRun): Array<{ label: string; value: string }> {
  return [
    { label: "Workflow", value: run.workflowName },
    { label: "Workflow id", value: run.workflowId },
    { label: "Version", value: run.version },
    { label: "Connection", value: run.connection },
    // Quoted and labelled: they are the request's own words, not a description
    // of what the workflow does.
    {
      label: "Payload field names (from the request, not verified)",
      value: run.payloadFields.map((name) => (name === "…" ? name : `"${name.replace(/"/g, "'")}"`)).join(", ") || "none",
    },
  ];
}

/** The server's statement of what a confirmation does. */
export function n8nTriggerStatement(run: N8nApprovedRun, awaitingOthers = false): string {
  return `${awaitingOthers ? "Once approved, confirming" : "Confirming"} will trigger the workflow "${run.workflowName.replace(/"/g, "'")}".`;
}
