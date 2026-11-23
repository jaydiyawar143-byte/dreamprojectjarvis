import { BaseTool } from "../base-tool.js";
import type {
  ToolResult,
  ToolContext,
  IN8nRepository,
  N8nExecutionRecord,
  N8nTriggerResult,
} from "@jarvis/core";

// ---------------------------------------------------------------------------
// n8n workflow trigger tool (Sprint 5.4)
// ---------------------------------------------------------------------------
// Triggering an automation is the broadest external side effect in JARVIS: the
// workflow on the other side can send email, move money, or call any API its
// author wired up. JARVIS cannot know what it does, so the tool is declared
// EXTERNAL_SIDE_EFFECT with requiresApproval and is gated by the existing
// RISK_REQUIRES_APPROVAL table in ToolApprovalService — the same mechanism as
// the Meta write tools and whatsapp.send, with no n8n-specific exemption.
//
// The caller supplies a JARVIS workflowId, never a URL or webhook path. The
// path is resolved server-side from the per-user allow-list, so a caller can
// neither reach another tenant's workflow nor aim the trigger at an arbitrary
// host.
// ---------------------------------------------------------------------------

export interface N8nTriggerOptions {
  signal?: AbortSignal;
  /**
   * UEE-4.2B — awaited by the transport immediately before the request is
   * dispatched. The tool records "transmitted" here; if it throws, nothing is sent.
   */
  beforeSend?: () => Promise<void>;
}

/** Transport contract. The concrete implementation lives in @jarvis/n8n. */
export interface N8nTriggerProvider {
  triggerWorkflow(
    webhookPath: string,
    payload: Record<string, unknown>,
    correlation: { executionId: string; traceId: string },
    options?: N8nTriggerOptions
  ): Promise<N8nTriggerResult>;
}

/** Hashing + key derivation, injected so @jarvis/tools need not depend on @jarvis/n8n. */
export interface N8nKeyDeriver {
  hashPayload(payload: unknown): string;
  buildIdempotencyKey(userId: string, workflowId: string, payloadHash: string): string;
}

const MAX_PAYLOAD_BYTES = 64 * 1024;

/** Rejects anything that is not a plain JSON object of bounded size. */
export function validateTriggerPayload(raw: unknown): Record<string, unknown> | null {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== "object" || Array.isArray(raw)) return null;
  let serialized: string;
  try {
    serialized = JSON.stringify(raw);
  } catch {
    // Circular structures cannot be sent or hashed.
    return null;
  }
  if (typeof serialized !== "string") return null;
  if (Buffer.byteLength(serialized, "utf8") > MAX_PAYLOAD_BYTES) return null;
  return raw as Record<string, unknown>;
}

export class N8nTriggerWorkflowTool extends BaseTool {
  private readonly provider: N8nTriggerProvider;
  private readonly repo: IN8nRepository;
  private readonly keys: N8nKeyDeriver;

  constructor(provider: N8nTriggerProvider, repo: IN8nRepository, keys: N8nKeyDeriver) {
    super(
      "n8n.trigger",
      "Trigger n8n Workflow",
      "Start a registered n8n automation workflow. Requires human approval. The workflow may take actions outside JARVIS that cannot be undone.",
      "integration",
      [
        {
          name: "workflowId",
          type: "string",
          description: "JARVIS workflow id from the registered workflow list",
          required: true,
        },
        {
          name: "payload",
          type: "object",
          description: "JSON object passed to the workflow (max 64KB)",
          required: false,
        },
      ],
      true,
      ["read", "write"],
      "EXTERNAL_SIDE_EFFECT",
      "1.0.0",
      true
    );
    this.provider = provider;
    this.repo = repo;
    this.keys = keys;
  }

  async execute(params: Record<string, unknown>, context: ToolContext): Promise<ToolResult> {
    const workflowId = typeof params.workflowId === "string" ? params.workflowId.trim() : "";
    if (workflowId.length === 0) return this.failure("workflowId is required");

    const payload = validateTriggerPayload(params.payload);
    if (payload === null) {
      return this.failure("payload must be a JSON object no larger than 64KB");
    }

    // Server-side authorization AND allow-list resolution in one step. A
    // workflow belonging to another user is reported as not found, so this
    // cannot be used to probe which workflow ids exist.
    const workflow = await this.repo.findWorkflowForUser(context.userId, workflowId);
    if (!workflow) {
      return this.failure("Workflow not found or not available to this user");
    }

    // traceId is optional on ToolContext, but an execution row without one is
    // not auditable. Derive a stable fallback rather than storing an empty
    // string, so every run can still be correlated in the audit log.
    const traceId = context.traceId ?? `n8n-${context.userId}-${Date.now()}`;

    const payloadHash = this.keys.hashPayload(payload);
    const idempotencyKey = this.keys.buildIdempotencyKey(
      context.userId,
      workflow.id,
      payloadHash
    );

    // Claim an execution slot BEFORE contacting n8n, so a crash between the
    // claim and the request still leaves an auditable record.
    //
    // UEE-4.2B — the executor's id for this call travels with the claim, so a
    // callback that settles the run can resolve the task that ran it.
    const { record, created } = await this.repo.beginExecution({
      userId: context.userId,
      workflowId: workflow.id,
      idempotencyKey,
      payloadHash,
      traceId,
      ...(context.executionId ? { toolExecutionId: context.executionId } : {}),
    });

    if (!created) {
      // An identical trigger already exists. What is said about it follows what
      // JARVIS RECORDED, and the workflow is never started a second time here.
      return this.replay(record, workflow.id, context);
    }

    // `marked` is true once "about to send" was durably recorded. From then on
    // the request may have left, whatever happens next.
    let marked = false;
    let result: N8nTriggerResult;
    try {
      result = await this.provider.triggerWorkflow(
        workflow.webhookPath,
        payload,
        { executionId: record.id, traceId },
        {
          signal: context.signal,
          // Written immediately before the request is dispatched, by one
          // conditional UPDATE. If it cannot be written, nothing is sent.
          beforeSend: async () => {
            if (!(await this.repo.markTransmitting(record.id))) {
              throw new Error("the run is no longer eligible to be sent");
            }
            marked = true;
          },
        }
      );
    } catch (err) {
      const classified = (err as { classified?: { code: string; sideEffectPossible: boolean } })
        .classified;
      const message = err instanceof Error ? err.message : "n8n trigger failed";

      // A request that may have been transmitted may have started a workflow.
      // The transport says so when it knows; an error it did not classify after
      // "about to send" was recorded is read the same way. Recording it as
      // FAILED would invite a retry that double-fires: the run stays TRIGGERED
      // and the result says the outcome is UNKNOWN, as the Phase 10 journal does.
      const mayHaveStarted = classified ? classified.sideEffectPossible : marked;
      if (mayHaveStarted) {
        return this.unknown(
          `${message} — the workflow may have started; check the n8n execution log before retrying`,
          record.id
        );
      }

      // Rejected at the door, or never sent. `markFailed` moves only a run that
      // is still TRIGGERED, so it can never overwrite a result a callback applied.
      await this.repo
        .markFailed(record.id, classified?.code ?? "INTERNAL_ERROR", message)
        .catch(() => {});
      return { success: false, error: message, metadata: { toolId: this.id, workflowRunId: record.id } };
    }

    // The webhook's own answer fills the run's remote id and summary — and only
    // while the run is still waiting. A bookkeeping failure must not be reported
    // as a trigger failure, which would invite a duplicate run.
    await this.repo
      .markTriggered(record.id, result.remoteExecutionId, result.responseSummary)
      .catch(() => {});

    return this.success(
      {
        action: "n8n_trigger",
        workflowId: workflow.id,
        workflowName: workflow.name,
        executionId: record.id,
        remoteExecutionId: result.remoteExecutionId,
        status: "TRIGGERED",
        idempotent: false,
      },
      { toolId: this.id, risk: this.risk, userId: context.userId, workflowRunId: record.id }
    );
  }

  /** A failure whose side effect cannot be ruled out: `outcome: "unknown"` is how the outcome layer reads it. */
  private unknown(error: string, runId: string): ToolResult {
    return { success: false, error, metadata: { toolId: this.id, outcome: "unknown", workflowRunId: runId } };
  }

  /**
   * UEE-4.2B — an identical trigger was already claimed. Nothing is sent. Each
   * recorded state has its own honest answer; none of them is a fresh success.
   */
  private replay(record: N8nExecutionRecord, workflowId: string, context: ToolContext): ToolResult {
    const meta = { toolId: this.id, risk: this.risk, userId: context.userId, workflowRunId: record.id };
    const base = { action: "n8n_trigger", workflowId, executionId: record.id, status: record.status, idempotent: true };
    switch (record.status) {
      case "SUCCEEDED":
        return this.success({ ...base, message: "An identical trigger already completed; it was not sent again" }, meta);
      case "TRIGGERED":
        // Accepted earlier and not yet confirmed: pending, not a new success.
        return this.success(
          { ...base, message: "An identical trigger was already submitted and is awaiting confirmation; it was not sent again" },
          meta
        );
      case "TIMED_OUT":
        return this.unknown(
          "An identical trigger was sent and no confirmation arrived in time, so it was not sent again; check the n8n execution log before retrying",
          record.id
        );
      default:
        // FAILED after the request was sent (or any state this does not know):
        // not resent, and not described as a success.
        return {
          success: false,
          error: "An identical trigger already failed and may have reached n8n, so it was not sent again",
          metadata: { toolId: this.id, workflowRunId: record.id },
        };
    }
  }

}
