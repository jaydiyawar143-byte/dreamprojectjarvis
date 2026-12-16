import { BaseTool } from "../base-tool.js";
import { N8N_LIFECYCLE_VERSION, computeParamsHash, n8nApprovalBinding, n8nPayloadForms, sameN8nDestination, validatePayloadAgainstContract } from "@jarvis/core";
import { withSafeTerminalTransitions } from "../execution-journal.js";
import { isConfirmedByCard, spendCardConfirmation } from "../n8n-card-confirmation.js";
import type {
  ExecutionJournalPort,
  IApprovalConsumptionPort,
  N8nApprovalBinding,
  N8nPayloadForms,
  N8nRunKey,
  ToolResult,
  ToolContext,
  IN8nRepository,
  N8nExecutionRecord,
  N8nInputContract,
  N8nTriggerResult,
  N8nWorkflowRecord,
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
//
// A3 — ONLY THE APPROVAL CARD'S CONFIRM STARTS A RUN. An approved approval is
// not enough: the call must be the card's own (n8n-card-confirmation.ts). Tasks,
// schedules, integration actions and direct executor calls are all refused
// here, before an approval is spent.
//
// A3 — ONE APPROVAL, ONE ATTEMPT, ONE DESTINATION. The approval records where
// it points (`N8nApprovalBinding`, written by the approval store). The tool
// compares that with the row now and again immediately before dispatch, and
// spends the approval — atomically with a journal claim, one journal row per
// approval — before a run is claimed. Whether a payload is SENT twice is still
// decided by the run's idempotency key, as before: a run that provably never
// left may be attempted again, under a new approval.
//
// ONLY `workflowId` AND `payload` are accepted: anything else would be hashed
// into an approval that a screen might repeat as fact.
//
// ONE PAYLOAD, ONE RUN. A new run's key hashes the payload with its keys sorted.
// An earlier run is found by its `payloadHash`, what was sent, never by the key
// it sits under: keys are retired and taken again. Runs stored by the earlier,
// order-sensitive release are found by every order it can have had; where there
// are too many to try and one of them may have been sent, nothing is sent. The
// journal says SUCCEEDED only when the run is recorded as succeeded.
//
// A FOUND RUN IS REPLAYED, NEVER CLAIMED. Claiming its key again could retire a
// run the sweep failed meanwhile and send beside a concurrent request. Only the
// sorted payload's key is ever claimed, by the unique constraint. What the tool
// answers follows the recorded run, so a callback that arrived first is not
// contradicted.
//
// An OLDER release cannot find most runs made here: docs/DEPLOYMENT.md says what
// a rollback must switch off.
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

/**
 * What a registered workflow is declared to take, if anything is. Optional and
 * hosting-independent: a customer-owned connection, a managed one or a stored
 * declaration can each supply one. A source that says `unknown` — or no source
 * at all — leaves the payload held only to the size and shape rules below.
 */
export interface N8nInputContractSource {
  contractFor(userId: string, workflowId: string): Promise<N8nInputContract>;
}

/**
 * Phase B.1 — whether this user may run workflows through the connection NOW.
 * Answered by the server from the connection's owner and the user's membership;
 * nothing a model sends reaches it.
 */
export interface N8nExecutionAccess {
  canExecute(userId: string): Promise<boolean>;
}

export type N8nRunVerdict = { ok: true } | { ok: false; reason: string };

/**
 * Phase B.2 — whether THIS registered workflow may be run through the current
 * connection. `check` runs before anything is claimed and may ask the instance
 * for the workflow's version; `recheck` runs immediately before dispatch and
 * reads only what the server holds. Reasons are fixed sentences.
 */
export interface N8nRunGuard {
  check(userId: string, workflow: N8nWorkflowRecord): Promise<N8nRunVerdict>;
  recheck(userId: string, workflow: N8nWorkflowRecord): Promise<N8nRunVerdict>;
}

/** A3 — reads and spends the approval for a run. */
export interface N8nApprovalPort extends IApprovalConsumptionPort {
  findByIdForUser(id: string, userId: string): Promise<{ toolId: string; binding?: N8nApprovalBinding } | null>;
}

export interface N8nApprovalGate {
  approvals: N8nApprovalPort;
  /** The durable execution journal: an approval is consumed only with a claim on it. */
  journal: ExecutionJournalPort;
}

const NOT_APPROVED = "This run has no approval, so nothing was sent.";
const CARD_ONLY = "A workflow runs only from the Confirm button on its approval card, so nothing was sent.";
const APPROVAL_UNREADABLE = "The approval could not be checked, so nothing was sent.";
const DESTINATION_CHANGED = "The workflow or its destination changed after this run was approved, so nothing was sent. Approve it again.";

const PARAMETERS: ReadonlySet<string> = new Set(["workflowId", "payload"]);
const UNEXPECTED_PARAMETERS = "n8n.trigger takes only workflowId and payload; nothing was sent.";
const EARLIER_UNREADABLE = "Earlier runs of this workflow could not be checked, so nothing was sent.";
const EARLIER_UNCOMPARABLE =
  "An earlier run of this workflow may have been sent and this payload cannot be compared with it, so nothing was sent. Check the n8n execution log, or use a payload with fewer fields.";
const PAYLOAD_NOT_OBJECT = "payload must be a JSON object no larger than 64KB";
/** How hard the search for an earlier, order-sensitive key may try. */
const MAX_ORDERINGS = 50_000;
const MAX_COMPARED_BYTES = 32 * 1024 * 1024;
/** The longest the search runs before letting other work in. */
const SEARCH_SLICE_MS = 20;
const SEARCH_ABANDONED = "The call was abandoned before earlier runs were compared, so nothing was sent.";
/** The ids the server issues: nothing else is a workflow id. */
const WORKFLOW_ID = /^[A-Za-z0-9_-]{1,100}$/;
const INVALID_WORKFLOW_ID = "workflowId is required: the id of a registered workflow";
const NEVER_LEFT = "The earlier attempt never left, and nothing was sent now. Approve the run again.";
const BEING_PREPARED = "An identical trigger is being prepared and is not recorded as sent, so nothing was sent now";
const REPORTED_FAILURE = "The workflow reported a failure";

const neverSent = (run: N8nRunKey) => run.status === "FAILED" && run.transmittedAt === null && run.lifecycleVersion === N8N_LIFECYCLE_VERSION;
/** Of several runs of one payload that may have been sent, the least settled is reported first. */
const caution = (run: N8nRunKey) => (run.status === "TRIGGERED" || run.status === "TIMED_OUT" ? 0 : run.status === "SUCCEEDED" ? 1 : 2);

const NOT_ALLOWED = "Your account is not allowed to run workflows through this n8n connection. Nothing was sent.";
const PERMISSION_UNCHECKED = "Your permission to run n8n workflows could not be checked, so nothing was sent.";
const WORKFLOW_UNCHECKED = "The workflow could not be checked, so nothing was sent.";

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

  private readonly contracts: N8nInputContractSource | undefined;

  private readonly access: N8nExecutionAccess | undefined;

  private readonly guard: N8nRunGuard | undefined;

  private readonly approval: N8nApprovalGate | undefined;

  constructor(provider: N8nTriggerProvider, repo: IN8nRepository, keys: N8nKeyDeriver, contracts?: N8nInputContractSource, access?: N8nExecutionAccess, guard?: N8nRunGuard, approval?: N8nApprovalGate) {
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
    this.contracts = contracts;
    this.access = access;
    this.guard = guard;
    // Absent: nothing can be sent. There is no unapproved path.
    this.approval = approval ? { approvals: approval.approvals, journal: withSafeTerminalTransitions(approval.journal) } : undefined;
    this.repo = repo;
    this.keys = keys;
  }

  override validate(params: Record<string, unknown>): boolean {
    return (
      super.validate(params) &&
      Object.keys(params).every((key) => PARAMETERS.has(key)) &&
      this.isWorkflowId(params.workflowId) &&
      this.readPayload(params).ok
    );
  }

  private isWorkflowId(value: unknown): value is string {
    return typeof value === "string" && WORKFLOW_ID.test(value);
  }

  /** The one rule for a payload, asked before an approval exists and again before a send. */
  private readPayload(
    params: Record<string, unknown>
  ): { ok: true; payload: Record<string, unknown>; forms: Extract<N8nPayloadForms, { ok: true }> } | { ok: false; error: string } {
    // Absent is "no payload"; an explicit null is a value that is not an object.
    const payload = params.payload === null ? null : validateTriggerPayload(params.payload);
    if (payload === null) return { ok: false, error: PAYLOAD_NOT_OBJECT };
    const forms = n8nPayloadForms(payload);
    if (!forms.ok) return { ok: false, error: `payload holds ${forms.reason}, which cannot be sent unambiguously` };
    return { ok: true, payload, forms };
  }

  async execute(params: Record<string, unknown>, context: ToolContext): Promise<ToolResult> {
    if (!Object.keys(params).every((key) => PARAMETERS.has(key))) return this.failure(UNEXPECTED_PARAMETERS);

    const workflowId = params.workflowId;
    if (!this.isWorkflowId(workflowId)) return this.failure(INVALID_WORKFLOW_ID);

    const read = this.readPayload(params);
    if (!read.ok) return this.failure(read.error);
    const { payload, forms } = read;

    // Phase B.1 — permission on the connection comes first, so nothing about a
    // workflow is read for somebody who may not run one. An answer that cannot
    // be had is a refusal.
    const refusedPermission = await this.permissionRefusal(context.userId);
    if (refusedPermission) return this.failure(refusedPermission);

    // Server-side authorization AND allow-list resolution in one step. A
    // workflow belonging to another user is reported as not found, so this
    // cannot be used to probe which workflow ids exist.
    const workflow = await this.repo.findWorkflowForUser(context.userId, workflowId);
    if (!workflow) {
      return this.failure("Workflow not found or not available to this user");
    }

    // A3 — the approval must be this account's, and for this destination.
    const approvalId = context.approvalId;
    if (!approvalId) return this.failure(NOT_APPROVED);
    if (!isConfirmedByCard(approvalId, context.userId)) return this.failure(CARD_ONLY);
    if (!this.approval) return this.failure(APPROVAL_UNREADABLE);
    let approved: N8nApprovalBinding | undefined;
    try {
      const approvalRecord = await this.approval.approvals.findByIdForUser(approvalId, context.userId);
      if (!approvalRecord || approvalRecord.toolId !== this.id) return this.failure(NOT_APPROVED);
      approved = approvalRecord.binding;
    } catch {
      return this.failure(APPROVAL_UNREADABLE);
    }
    if (!approved || !sameN8nDestination(approved, n8nApprovalBinding(workflow))) {
      // Spent, not left waiting: the executor would otherwise keep choosing this
      // approval for the same request, and no fresh one could be asked for.
      const retired = await this.consume(approvalId, params, context);
      if (retired.ok) await this.approval.journal.markFailed(retired.journalId, { code: "APPROVAL_OUTDATED", message: DESTINATION_CHANGED });
      return this.failure(DESTINATION_CHANGED);
    }

    // Phase B.2 — it must belong to the current connection, at the approved version.
    const ineligible = await this.workflowRefusal("check", context.userId, workflow);
    if (ineligible) return this.failure(ineligible);

    // A declared input contract is enforced BEFORE anything is claimed or sent:
    // a payload that does not match it never gets an execution row, never
    // reaches the transport, and the run is not "sent" in any sense. An
    // undeclared contract is not invented — such a payload goes through as
    // before. A source that cannot answer refuses: not knowing whether the
    // inputs are acceptable is not permission to send them.
    let inputsChecked: "declared" | "not_checked" = "not_checked";
    if (this.contracts) {
      let contract: N8nInputContract;
      try {
        contract = await this.contracts.contractFor(context.userId, workflow.id);
      } catch {
        return this.failure("The workflow's inputs could not be checked, so nothing was sent.");
      }
      const check = validatePayloadAgainstContract(contract, payload);
      if (!check.ok) {
        return this.failure(`The payload does not match what this workflow takes (${check.issues.join("; ")}). Nothing was sent.`);
      }
      if (contract.source === "declared") inputsChecked = "declared";
    }

    // traceId is optional on ToolContext, but an execution row without one is
    // not auditable. Derive a stable fallback rather than storing an empty
    // string, so every run can still be correlated in the audit log.
    const traceId = context.traceId ?? `n8n-${context.userId}-${Date.now()}`;

    // A3 — which run this payload is, before the approval is spent.
    const run = await this.runKey(context.userId, workflow.id, payload, forms, context.signal);
    if (!run.ok) return this.failure(run.error);

    // The card's confirmation is good for one send, taken here.
    if (!spendCardConfirmation(approvalId, context.userId)) return this.failure(CARD_ONLY);

    // A3 — spend the approval, atomically with its journal claim. Every check
    // that can refuse has passed; a second use of it stops here.
    const claim = await this.consume(approvalId, params, context);
    if (!claim.ok) return this.failure(claim.error);
    const journal = this.approval.journal;

    // A run of this payload that may have been sent was found: report it. It is
    // never claimed, whatever happens to it between that read and now.
    if (run.earlierRunId) {
      const found = await this.repo.findExecutionForUser(context.userId, run.earlierRunId).catch(() => null);
      if (!found) {
        await journal.markUnknown(claim.journalId, { code: "AWAITING_CONFIRMATION", message: "The earlier run could not be read" });
        return this.unknown("An earlier identical run could not be read, so nothing was sent", run.earlierRunId);
      }
      await this.settle(journal, claim.journalId, context.userId, found.id);
      return this.replayFound(found, workflow.id, context);
    }

    // Claim an execution slot BEFORE contacting n8n, so a crash between the
    // claim and the request still leaves an auditable record.
    //
    // UEE-4.2B — the executor's id for this call travels with the claim, so a
    // callback that settles the run can resolve the task that ran it.
    const { record, created } = await this.repo
      .beginExecution({
        userId: context.userId,
        workflowId: workflow.id,
        idempotencyKey: run.idempotencyKey,
        payloadHash: run.payloadHash,
        traceId,
        ...(context.executionId ? { toolExecutionId: context.executionId } : {}),
      })
      .catch(async (err: unknown) => {
        await journal.markFailed(claim.journalId, { code: "RUN_NOT_CLAIMED", message: "No run was started" });
        throw err;
      });

    if (!created) {
      // An identical trigger already exists. What is said about it follows what
      // JARVIS RECORDED, and the workflow is never started a second time here.
      const replayed = this.replay(record, workflow.id, context);
      await this.settle(journal, claim.journalId, context.userId, record.id);
      return replayed;
    }

    // `marked` is true once "about to send" was durably recorded. From then on
    // the request may have left, whatever happens next.
    let marked = false;
    // Phase B.2 — why the last check refused, when it did.
    let refusal: string | null = null;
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
            // Phase B.2 — the approval is not the permission. Both are asked
            // AGAIN here, so a grant revoked or a workflow changed since the
            // approval stops the send. Before the mark: a refused run provably
            // never left.
            refusal =
              (await this.permissionRefusal(context.userId)) ??
              (await this.workflowRefusal("recheck", context.userId, workflow)) ??
              (await this.destinationRefusal(context.userId, workflow.id, approved));
            if (refusal) throw new Error("the run is not authorized");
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
      const message = refusal ?? (err instanceof Error ? err.message : "n8n trigger failed");

      // A request that may have been transmitted may have started a workflow.
      // The transport says so when it knows; an error it did not classify after
      // "about to send" was recorded is read the same way. Recording it as
      // FAILED would invite a retry that double-fires: the run stays TRIGGERED
      // and the result says the outcome is UNKNOWN, as the Phase 10 journal does.
      const mayHaveStarted = classified ? classified.sideEffectPossible : marked;
      if (mayHaveStarted) {
        const recorded = await this.settle(journal, claim.journalId, context.userId, record.id);
        // A signed callback is the authority over a transport that lost track.
        if (recorded === "SUCCEEDED") return this.confirmed(workflow.id, record.id, context);
        if (recorded === "FAILED") return this.reportedFailure(record.id);
        return this.unknown(
          `${message} — the workflow may have started; check the n8n execution log before retrying`,
          record.id
        );
      }

      // Rejected at the door, or never sent. `markFailed` moves only a run that
      // is still TRIGGERED, so it can never overwrite a result a callback applied.
      const closed = await this.repo
        .markFailed(record.id, classified?.code ?? "INTERNAL_ERROR", message)
        .catch(() => false);
      if (closed) {
        await journal.markFailed(claim.journalId, { code: classified?.code ?? "INTERNAL_ERROR", message: "The request was not accepted" });
      } else if ((await this.settle(journal, claim.journalId, context.userId, record.id)) === "SUCCEEDED") {
        // A signed callback confirmed the run before the transport reported a
        // rejection. The callback is the authority: this is not a failure.
        return this.confirmed(workflow.id, record.id, context);
      }
      return { success: false, error: message, metadata: { toolId: this.id, workflowRunId: record.id } };
    }

    // The webhook's own answer fills the run's remote id and summary — and only
    // while the run is still waiting. A bookkeeping failure must not be reported
    // as a trigger failure, which would invite a duplicate run.
    await this.repo
      .markTriggered(record.id, result.remoteExecutionId, result.responseSummary)
      .catch(() => {});
    const recorded = await this.settle(journal, claim.journalId, context.userId, record.id);
    if (recorded === "FAILED") return this.reportedFailure(record.id);

    return this.success(
      {
        action: "n8n_trigger",
        workflowId: workflow.id,
        workflowName: workflow.name,
        executionId: record.id,
        remoteExecutionId: result.remoteExecutionId,
        status: recorded === "SUCCEEDED" ? "SUCCEEDED" : "TRIGGERED",
        idempotent: false,
        inputsChecked,
        ...(inputsChecked === "not_checked"
          ? { inputNote: "No input contract is declared for this workflow, so the payload was not checked against what the workflow expects." }
          : {}),
      },
      { toolId: this.id, risk: this.risk, userId: context.userId, workflowRunId: record.id }
    );
  }

  /**
   * A3 — one journal row per approval, and `consumeForExecution` spends the
   * approval and claims that row in one transaction: of two attempts, one wins.
   * The store also checks user, tool, parameters hash, state and expiry.
   */
  private async consume(
    approvalId: string,
    params: Record<string, unknown>,
    context: ToolContext
  ): Promise<{ ok: true; journalId: string } | { ok: false; error: string }> {
    const gate = this.approval!;
    const paramsHash = computeParamsHash(params);
    try {
      const row = await gate.journal.begin({
        userId: context.userId,
        toolId: this.id,
        idempotencyKey: `${this.id}:${approvalId}`,
        paramsHash,
        provider: "n8n",
        traceId: context.traceId,
        approvalId,
      });
      const result = await gate.approvals.consumeForExecution({
        approvalId,
        userId: context.userId,
        toolId: this.id,
        paramsHash,
        executionId: row.executionId,
      });
      if (!result.ok) return { ok: false, error: `Approval denied: ${result.reason}. Nothing was sent.` };
      return { ok: true, journalId: row.executionId };
    } catch {
      return { ok: false, error: APPROVAL_UNREADABLE };
    }
  }

  /**
   * A3 — an earlier run of this payload which may have been sent (to be replayed,
   * never claimed), or else the sorted payload's key to claim.
   *
   * Earlier runs are matched on `payloadHash`, which never changes. A run made
   * here stores one hash of the sorted payload. A run stored by the earlier
   * release stores a hash of the payload as written, and its key was built from
   * that same hash (still true after that key is retired). Runs that provably
   * never left decide nothing: they are neither matched nor retired for another
   * order, and stay as they are.
   */
  private async runKey(
    userId: string,
    workflowId: string,
    payload: Record<string, unknown>,
    forms: Extract<N8nPayloadForms, { ok: true }>,
    signal?: AbortSignal
  ): Promise<{ ok: true; idempotencyKey: string; payloadHash: string; earlierRunId?: string } | { ok: false; error: string }> {
    const keyOf = (hash: string) => this.keys.buildIdempotencyKey(userId, workflowId, hash);
    const text = JSON.stringify(forms.canonical);
    const canonicalKey = keyOf(this.keys.hashPayload(forms.canonical));
    const payloadHash = this.keys.hashPayload(`canonical-v1\n${text}`);

    let runs: N8nRunKey[];
    try {
      runs = await this.repo.listRunKeys(userId, workflowId);
    } catch {
      return { ok: false, error: EARLIER_UNREADABLE };
    }
    const maySent = runs.filter((run) => !neverSent(run));
    const matches = maySent.filter((run) => run.payloadHash === payloadHash);

    const fromEarlierRelease = maySent.filter((run) => {
      const original = keyOf(run.payloadHash);
      return run.idempotencyKey === original || run.idempotencyKey.startsWith(`${original}:retired:`);
    });
    if (fromEarlierRelease.length > 0) {
      const byHash = new Map<string, N8nRunKey[]>();
      for (const run of fromEarlierRelease) byHash.set(run.payloadHash, [...(byHash.get(run.payloadHash) ?? []), run]);
      const seen = new Set<string>();
      const lookUp = (value: unknown) => {
        const hash = this.keys.hashPayload(value);
        if (seen.has(hash)) return;
        seen.add(hash);
        matches.push(...(byHash.get(hash) ?? []));
      };
      // The two likeliest orders cost nothing, whatever the limits say.
      lookUp(payload);
      lookUp(forms.canonical);
      if (forms.orderingCount <= MAX_ORDERINGS && forms.orderingCount * Buffer.byteLength(text, "utf8") <= MAX_COMPARED_BYTES) {
        let since = Date.now();
        for (const ordering of forms.orderings()) {
          lookUp(ordering);
          if (Date.now() - since < SEARCH_SLICE_MS) continue;
          await new Promise<void>((resolve) => setImmediate(resolve));
          if (signal?.aborted) return { ok: false, error: SEARCH_ABANDONED };
          since = Date.now();
        }
      } else if (matches.length === 0) {
        // Any of those runs may be this payload in an order that was not tried.
        return { ok: false, error: EARLIER_UNCOMPARABLE };
      }
    }

    // Ties are broken by key, so two calls at once choose the same run.
    const found = matches.sort((a, b) => caution(a) - caution(b) || a.idempotencyKey.localeCompare(b.idempotencyKey))[0];
    return { ok: true, idempotencyKey: canonicalKey, payloadHash, ...(found ? { earlierRunId: found.id } : {}) };
  }

  /**
   * A3 — the journal row follows what is RECORDED about the run: success and
   * failure only when the run says so, otherwise unknown. A webhook that
   * accepted a request has not said the workflow succeeded.
   */
  private async settle(journal: ExecutionJournalPort, journalId: string, userId: string, runId: string): Promise<string | undefined> {
    let status: string | undefined;
    try {
      status = (await this.repo.findExecutionForUser(userId, runId))?.status;
    } catch {
      status = undefined;
    }
    if (status === "SUCCEEDED") await journal.markSucceeded(journalId, runId);
    else if (status === "FAILED") await journal.markFailed(journalId, { code: "RUN_FAILED", message: "The run is recorded as failed" });
    else await journal.markUnknown(journalId, { code: "AWAITING_CONFIRMATION", message: "The workflow's outcome is not confirmed" });
    return status;
  }

  /** A3 — the row as it is NOW against what was approved. Unreadable is a refusal. */
  private async destinationRefusal(userId: string, workflowId: string, approved: N8nApprovalBinding): Promise<string | null> {
    try {
      const row = await this.repo.findWorkflowForUser(userId, workflowId);
      return row && sameN8nDestination(approved, n8nApprovalBinding(row)) ? null : DESTINATION_CHANGED;
    } catch {
      return WORKFLOW_UNCHECKED;
    }
  }

  /** Why this user may not run through the connection now, or null. Unreadable is a refusal. */
  private async permissionRefusal(userId: string): Promise<string | null> {
    if (!this.access) return null;
    try {
      return (await this.access.canExecute(userId)) ? null : NOT_ALLOWED;
    } catch {
      return PERMISSION_UNCHECKED;
    }
  }

  private async workflowRefusal(phase: "check" | "recheck", userId: string, workflow: N8nWorkflowRecord): Promise<string | null> {
    if (!this.guard) return null;
    try {
      const verdict = await this.guard[phase](userId, workflow);
      return verdict.ok ? null : `${verdict.reason} Nothing was sent.`;
    } catch {
      return WORKFLOW_UNCHECKED;
    }
  }

  /** A signed callback recorded success. */
  private confirmed(workflowId: string, runId: string, context: ToolContext): ToolResult {
    return this.success(
      { action: "n8n_trigger", workflowId, executionId: runId, status: "SUCCEEDED", idempotent: false },
      { toolId: this.id, risk: this.risk, userId: context.userId, workflowRunId: runId }
    );
  }

  /** A signed callback recorded failure. */
  private reportedFailure(runId: string): ToolResult {
    return { success: false, error: REPORTED_FAILURE, metadata: { toolId: this.id, workflowRunId: runId } };
  }

  /**
   * A run found in the history, as it is NOW. It may not have left: still being
   * prepared, or failed by the sweep since it was read. Neither is called sent.
   */
  private replayFound(record: N8nExecutionRecord, workflowId: string, context: ToolContext): ToolResult {
    if (record.status === "TRIGGERED" && record.transmittedAt === null) return this.unknown(BEING_PREPARED, record.id);
    if (neverSent(record)) return { success: false, error: NEVER_LEFT, metadata: { toolId: this.id, workflowRunId: record.id } };
    return this.replay(record, workflowId, context);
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
