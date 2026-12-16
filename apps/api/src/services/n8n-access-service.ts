// ---------------------------------------------------------------------------
// n8n Phase B.3 — workflow self-service, access requests and assignments. The
// one implementation behind the access API and the `n8n.access.*` tools.
//
// TWO PATHS, never more. The OWNER of the Organization that owns n8n adds a
// workflow to their own allow-list with no second person. Anyone else asks, and
// an owner or admin who is not them assigns it. Neither approves a run: every
// run still needs the runner's own approval, and the run guard re-reads the
// assignment immediately before sending.
//
// THE SCOPE IS THE SERVER'S: the connection's owner record and the configured
// instance. A caller names only a workflow, a request or an assignment id, and
// each is looked up inside that scope. A name that was confirmed must match.
//
// A WORKFLOW IS ONE THE LIBRARY SAW. Browsing needs `workflow_read` and reads no
// n8n; adding or approving makes the same single narrow read and checks as an
// approved proposal (`readUsableWebhook`).
// ---------------------------------------------------------------------------

import {
  AUTOMATION_LIBRARY_PROVIDER,
  inspectLibraryEntry,
  isLibraryEntryId,
  LIBRARY_LIST_LIMIT_MAX,
  LIBRARY_SEARCH_MAX,
  libraryEntryRef,
  SHARED_INTEGRATION_CONNECTORS,
  type AutomationLibraryStore,
  type LibraryResult,
  type LibraryScope,
  type LibraryTriggerTargetSource,
  type N8nAccessExpectation,
  type N8nAccessRequestRecord,
  type N8nAccessRequestView,
  type N8nAccessStore,
  type N8nConnectionScope,
  type N8nWorkflowAccessPort,
  type TenantRole,
} from "@jarvis/core";
import { rolesHoldingSharedPermission } from "@jarvis/security";
import { readUsableWebhook } from "./automation-library/trigger-target.js";
import type { N8nConnectionAccess } from "./n8n-discovery-service.js";
import { SHARED_ACCESS_UNVERIFIED, sharedConnectionUnavailable, type SharedConnectionAccessPort } from "./tenancy/shared-connection-access.js";

export interface N8nWorkflowAccessServiceDeps {
  access: SharedConnectionAccessPort;
  /** Role plus grant, read now. */
  workflowAccess: N8nConnectionAccess;
  store: N8nAccessStore;
  library: Pick<AutomationLibraryStore, "listEntries" | "findEntry">;
  /** Null when n8n is not configured on this server. */
  instanceKey: string | null;
  triggerTargets: LibraryTriggerTargetSource | null;
  /** For refused attempts; a change that happens is audited by the store itself. */
  audit: { log(entry: { userId: string; action: string; result: "rejected"; metadata?: Record<string, unknown> }): Promise<unknown> };
}

const N8N_REST = SHARED_INTEGRATION_CONNECTORS.n8n;
const ID = /^[A-Za-z0-9_-]{1,64}$/;
/** Who may be assigned a workflow somebody else approved. A viewer never runs one. */
const ASSIGNEE_ROLES: readonly TenantRole[] = ["owner", "admin", "member"];

type Refusal = { ok: false; status: number; code: string; message: string };
const refuse = (status: number, code: string, message: string): Refusal => ({ ok: false, status, code, message });

const UNVERIFIED = () => refuse(503, "AUTHORIZATION_UNAVAILABLE", SHARED_ACCESS_UNVERIFIED);
const UNAVAILABLE = () => refuse(503, "ACCESS_UNAVAILABLE", "Workflow access could not be read or saved right now, so nothing was changed.");
const NOT_MANAGER = () => refuse(403, "PERMISSION_DENIED", "Only an owner or admin of your organization can manage who may use a workflow.");
const NO_REQUEST = () => refuse(404, "REQUEST_NOT_FOUND", "No access request of your organization has that id.");
const NO_ASSIGNMENT = () => refuse(404, "ASSIGNMENT_NOT_FOUND", "No workflow assignment of your organization has that id.");
const DECIDED = () => refuse(409, "ALREADY_DECIDED", "That request was already decided the other way. Nothing was changed.");
const NAME_MISMATCH = () =>
  refuse(409, "NAME_MISMATCH", "The workflow or member named does not match the record, so nothing was changed. List them again.");

interface Caller {
  role: TenantRole;
  scope: N8nConnectionScope;
}

export class N8nWorkflowAccessService implements N8nWorkflowAccessPort {
  constructor(private readonly deps: N8nWorkflowAccessServiceDeps) {}

  // -------------------------------------------------------------------------
  // Discovery, self-service and requests
  // -------------------------------------------------------------------------

  async available(userId: string, options: { search?: string } = {}) {
    return this.guarded(async () => {
      const caller = await this.reader(userId);
      if (!caller.ok) return caller;
      const search = options.search?.trim().slice(0, LIBRARY_SEARCH_MAX);
      const page = await this.deps.library.listEntries(this.libraryScope(caller.value.scope), {
        presence: "present",
        page: 1,
        limit: LIBRARY_LIST_LIMIT_MAX,
        ...(search ? { search } : {}),
      });
      const [assignments, requests] = await Promise.all([
        this.deps.store.listAssignments(caller.value.scope, userId),
        this.deps.store.listRequests(caller.value.scope, { requesterId: userId }),
      ]);
      const workflows = page.items.flatMap((entry) => {
        const found = this.runnable(entry);
        if (!found.ok) return [];
        const { entryId, name, versionId } = found.value;
        const ref = libraryEntryRef(caller.value.scope.instanceKey, entryId);
        const latest = requests.find((r) => r.entryId === entryId && r.versionId === versionId);
        return [
          {
            entryId,
            name,
            versionId,
            assigned: assignments.some((a) => a.entryRef === ref && a.versionId === versionId),
            requestStatus: latest?.status ?? null,
          },
        ];
      });
      return {
        ok: true as const,
        value: { connectionId: caller.value.scope.instanceKey, workflows, truncated: page.total > page.items.length },
      };
    });
  }

  async addOwn(userId: string, entryId: string, expected: N8nAccessExpectation = {}) {
    const result = await this.guarded(async () => {
      // Owners hold both workflow permissions by role: no grant is asked of them.
      const caller = await this.member(userId);
      if (!caller.ok) return caller;
      if (caller.value.role !== "owner") {
        return refuse(403, "OWNER_ONLY", "Only the owner of your organization can add a workflow without a request. Request access to it instead.");
      }
      const entry = await this.entry(caller.value.scope, entryId);
      if (!entry.ok) return entry;
      const { name, versionId } = entry.value;
      if (expected.workflowName !== undefined && expected.workflowName !== name) return NAME_MISMATCH();
      if (!this.deps.triggerTargets) return UNAVAILABLE();
      const webhook = await readUsableWebhook(this.deps.triggerTargets, entryId, versionId, "request");
      if (!webhook.ok) return webhook;
      const outcome = await this.deps.store.assignOwn(caller.value.scope, {
        actorId: userId,
        actorRoles: ["owner"],
        entryId,
        versionId,
        webhookPath: webhook.path,
        name,
      });
      if (outcome === "actor_not_allowed") return NOT_MANAGER();
      if (outcome === "conflict") return this.conflict();
      return { ok: true as const, value: { entryId, versionId, workflowName: name, outcome } };
    });
    return this.recorded(userId, "n8n.workflow.self_add", result);
  }

  async request(userId: string, entryId: string) {
    const result = await this.guarded(async () => {
      const caller = await this.reader(userId);
      if (!caller.ok) return caller;
      if (caller.value.role === "owner") {
        return refuse(409, "OWNER_SELF_SERVICE", "You own this organization: add the workflow to your own list directly.");
      }
      if (!ASSIGNEE_ROLES.includes(caller.value.role)) {
        return refuse(403, "ROLE_NOT_ELIGIBLE", "A viewer cannot run workflows, so there is nothing to request.");
      }
      const entry = await this.entry(caller.value.scope, entryId);
      if (!entry.ok) return entry;
      const { name, versionId } = entry.value;
      const ref = libraryEntryRef(caller.value.scope.instanceKey, entryId);
      const held = await this.deps.store.listAssignments(caller.value.scope, userId);
      if (held.some((a) => a.entryRef === ref && a.versionId === versionId)) {
        return refuse(409, "ALREADY_ASSIGNED", "This workflow is already on your list at its current version.");
      }
      const made = await this.deps.store.createRequest(caller.value.scope, { requesterId: userId, entryId, versionId, workflowName: name });
      return { ok: true as const, value: { request: this.view(made.request), existing: made.existing } };
    });
    return this.recorded(userId, "n8n.access.request", result);
  }

  async mine(userId: string) {
    return this.guarded(async () => {
      const caller = await this.member(userId);
      if (!caller.ok) return caller;
      const standing = await this.deps.workflowAccess.standing(userId);
      const [requests, assignments] = await Promise.all([
        this.deps.store.listRequests(caller.value.scope, { requesterId: userId }),
        this.deps.store.listAssignments(caller.value.scope, userId),
      ]);
      // Without workflow_read, a person's own request history is not repeated to them.
      const read = standing?.read === true;
      return {
        ok: true as const,
        value: {
          requests: read ? requests.map((r) => this.view(r)) : [],
          workflows: read ? assignments.map((a) => ({ assignmentId: a.assignmentId, name: a.name, versionId: a.versionId })) : [],
          canExecute: standing?.execute === true,
        },
      };
    });
  }

  // -------------------------------------------------------------------------
  // Review and revocation — owners and admins
  // -------------------------------------------------------------------------

  async pending(userId: string) {
    return this.guarded(async () => {
      const caller = await this.manager(userId);
      if (!caller.ok) return caller;
      const scope = caller.value.scope;
      const rows = await this.deps.store.listRequests(scope, { status: "PENDING" });
      const requests = [];
      for (const row of rows) {
        const entry = await this.deps.library.findEntry(this.libraryScope(scope), row.entryId);
        const current = entry ? this.runnable(entry) : null;
        // What the assignment would carry: only an earlier row of this member's has any.
        const metadata = await this.deps.store.assignmentMetadata(scope, row.requesterId, row.entryId);
        requests.push({
          ...this.view(row),
          member: { userId: row.requesterId, name: row.requesterName },
          connectionId: scope.instanceKey,
          description: metadata?.description ?? null,
          inputContract: metadata?.declaresInputs ? ("declared" as const) : ("unknown" as const),
          versionCurrent: current?.ok === true && current.value.versionId === row.versionId,
        });
      }
      return { ok: true as const, value: { requests } };
    });
  }

  async approve(userId: string, requestId: string, expected: N8nAccessExpectation = {}) {
    const result = await this.guarded(async () => {
      const found = await this.reviewable(userId, requestId, expected);
      if (!found.ok) return found;
      const { scope, request } = found.value;
      const done = async (outcome: "approved" | "already_approved") => ({
        ok: true as const,
        value: { requestId, outcome, memberCanExecute: await this.deps.workflowAccess.canExecute(request.requesterId) },
      });
      // A decided request writes nothing again, so a repeat cannot restore a revoked assignment.
      if (request.status === "APPROVED") return done("already_approved");
      if (request.status === "REJECTED") return DECIDED();

      const notEligible = () =>
        refuse(409, "REQUESTER_NOT_ELIGIBLE", "That member may no longer see n8n workflows, so nothing was assigned. Grant workflow_read first.");
      if (!(await this.deps.workflowAccess.canRead(request.requesterId))) return notEligible();
      const entry = await this.entry(scope, request.entryId);
      if (!entry.ok) return entry;
      if (entry.value.versionId !== request.versionId) {
        return refuse(409, "VERSION_CHANGED", "The workflow changed since it was requested, so it was not assigned. It has to be requested again.");
      }
      if (!this.deps.triggerTargets) return UNAVAILABLE();
      const webhook = await readUsableWebhook(this.deps.triggerTargets, request.entryId, request.versionId, "request");
      if (!webhook.ok) return webhook;

      const outcome = await this.deps.store.approveRequest(scope, {
        actorId: userId,
        actorRoles: rolesHoldingSharedPermission("shared:write"),
        assigneeRoles: ASSIGNEE_ROLES,
        requestId,
        webhookPath: webhook.path,
        name: entry.value.name,
      });
      if (outcome === "actor_not_allowed") return NOT_MANAGER();
      if (outcome === "requester_not_eligible") return notEligible();
      if (outcome === "conflict") return this.conflict();
      if (outcome === "not_pending") {
        // Another reviewer got there first: say what they decided.
        const now = await this.deps.store.findRequest(scope, requestId);
        return now?.status === "APPROVED" ? done("already_approved") : DECIDED();
      }
      return done("approved");
    });
    return this.recorded(userId, "n8n.access.approve", result);
  }

  async reject(userId: string, requestId: string, expected: N8nAccessExpectation = {}) {
    const result = await this.guarded(async () => {
      const found = await this.reviewable(userId, requestId, expected);
      if (!found.ok) return found;
      const { scope, request } = found.value;
      const done = (outcome: "rejected" | "already_rejected") => ({ ok: true as const, value: { requestId, outcome } });
      if (request.status === "REJECTED") return done("already_rejected");
      if (request.status === "APPROVED") return DECIDED();
      const outcome = await this.deps.store.rejectRequest(scope, {
        actorId: userId,
        actorRoles: rolesHoldingSharedPermission("shared:write"),
        requestId,
      });
      if (outcome === "actor_not_allowed") return NOT_MANAGER();
      if (outcome === "not_pending") {
        const now = await this.deps.store.findRequest(scope, requestId);
        return now?.status === "REJECTED" ? done("already_rejected") : DECIDED();
      }
      return done("rejected");
    });
    return this.recorded(userId, "n8n.access.reject", result);
  }

  async assignments(userId: string) {
    return this.guarded(async () => {
      const caller = await this.manager(userId);
      if (!caller.ok) return caller;
      const rows = await this.deps.store.listAssignments(caller.value.scope);
      return {
        ok: true as const,
        value: {
          assignments: rows.map((a) => ({
            assignmentId: a.assignmentId,
            name: a.name,
            versionId: a.versionId,
            member: { userId: a.userId, name: a.userName },
            assignedAt: a.assignedAt,
          })),
        },
      };
    });
  }

  async revoke(userId: string, assignmentId: string, expected: N8nAccessExpectation = {}) {
    const result = await this.guarded(async () => {
      const caller = await this.manager(userId);
      if (!caller.ok) return caller;
      if (!ID.test(assignmentId)) return NO_ASSIGNMENT();
      const scope = caller.value.scope;
      if (expected.workflowName !== undefined || expected.memberName !== undefined) {
        const row = (await this.deps.store.listAssignments(scope)).find((a) => a.assignmentId === assignmentId);
        if (!row) return NO_ASSIGNMENT();
        if (
          (expected.workflowName !== undefined && expected.workflowName !== row.name) ||
          (expected.memberName !== undefined && expected.memberName !== row.userName)
        ) {
          return NAME_MISMATCH();
        }
      }
      const outcome = await this.deps.store.revokeAssignment(scope, {
        actorId: userId,
        actorRoles: rolesHoldingSharedPermission("shared:write"),
        assignmentId,
      });
      if (outcome === "actor_not_allowed") return NOT_MANAGER();
      if (outcome === "not_found") return NO_ASSIGNMENT();
      return { ok: true as const, value: { assignmentId, outcome } };
    });
    return this.recorded(userId, "n8n.workflow.revoke", result);
  }

  // -------------------------------------------------------------------------

  /** A member of the Organization that owns n8n, with the server's scope. */
  private async member(userId: string): Promise<{ ok: true; value: Caller } | Refusal> {
    const decision = await this.deps.access.check(userId, N8N_REST, "read");
    if (!decision.allowed) {
      if (decision.code === "AUTHORIZATION_UNAVAILABLE") return UNVERIFIED();
      return refuse(403, "NOT_AVAILABLE", sharedConnectionUnavailable("n8n"));
    }
    if (!this.deps.instanceKey) return refuse(503, "N8N_NOT_CONFIGURED", "n8n is not configured on this server.");
    return { ok: true, value: { role: decision.role, scope: { tenantId: decision.tenantId, instanceKey: this.deps.instanceKey } } };
  }

  /** A member who holds `workflow_read` — by role or by grant. */
  private async reader(userId: string): Promise<{ ok: true; value: Caller } | Refusal> {
    const caller = await this.member(userId);
    if (!caller.ok) return caller;
    if (!(await this.deps.workflowAccess.canRead(userId))) {
      return refuse(403, "PERMISSION_DENIED", "You do not have permission to see n8n workflows. Ask an owner or admin of your organization.");
    }
    return caller;
  }

  private async manager(userId: string): Promise<{ ok: true; value: Caller } | Refusal> {
    const caller = await this.member(userId);
    if (!caller.ok) return caller;
    return rolesHoldingSharedPermission("shared:write").includes(caller.value.role) ? caller : NOT_MANAGER();
  }

  private async reviewable(
    userId: string,
    requestId: string,
    expected: N8nAccessExpectation
  ): Promise<{ ok: true; value: { scope: N8nConnectionScope; request: N8nAccessRequestRecord } } | Refusal> {
    const caller = await this.manager(userId);
    if (!caller.ok) return caller;
    const request = ID.test(requestId) ? await this.deps.store.findRequest(caller.value.scope, requestId) : null;
    if (!request) return NO_REQUEST();
    if (request.requesterId === userId) return refuse(403, "SELF_REVIEW", "Another owner or admin has to decide your own request.");
    if (
      (expected.workflowName !== undefined && expected.workflowName !== request.workflowName) ||
      (expected.memberName !== undefined && expected.memberName !== request.requesterName)
    ) {
      return NAME_MISMATCH();
    }
    return { ok: true, value: { scope: caller.value.scope, request } };
  }

  private libraryScope(scope: N8nConnectionScope): LibraryScope {
    return { ...scope, providerId: AUTOMATION_LIBRARY_PROVIDER };
  }

  /** The library entry, when it is one this connection holds and could be run. */
  private async entry(scope: N8nConnectionScope, entryId: string) {
    const found = isLibraryEntryId(entryId) ? await this.deps.library.findEntry(this.libraryScope(scope), entryId) : null;
    if (!found) return refuse(404, "ENTRY_NOT_FOUND", "No workflow with that id is in your organization's library.");
    return this.runnable(found);
  }

  private runnable(entry: Parameters<typeof inspectLibraryEntry>[0]) {
    const inspection = inspectLibraryEntry(entry);
    if (inspection.stale.stale) return refuse(409, "ENTRY_STALE", "This workflow was not seen in the last complete scan. Synchronize the library first.");
    if (!inspection.versionId) return refuse(409, "VERSION_UNKNOWN", "n8n did not report a version for this workflow, so it cannot be assigned.");
    if (!inspection.trigger.kinds.some((k) => k.kind === "webhook")) {
      return refuse(409, "NO_WEBHOOK_TRIGGER", "This workflow has no webhook trigger, which running it needs.");
    }
    return { ok: true as const, value: { entryId: inspection.entryId, name: inspection.name, versionId: inspection.versionId } };
  }

  private view(request: N8nAccessRequestRecord): N8nAccessRequestView {
    return {
      requestId: request.id,
      workflowName: request.workflowName,
      entryId: request.entryId,
      versionId: request.versionId,
      status: request.status,
      requestedAt: request.createdAt,
      decidedAt: request.decidedAt,
    };
  }

  private conflict(): Refusal {
    return refuse(409, "ALLOWLIST_CONFLICT", "Another workflow on that account's list already uses this webhook, so it was not added.");
  }

  /** Anything that cannot be read or written is a refusal that changed nothing. */
  private async guarded<T>(run: () => Promise<LibraryResult<T>>): Promise<LibraryResult<T>> {
    try {
      return await run();
    } catch {
      return UNAVAILABLE();
    }
  }

  private async recorded<T>(userId: string, action: string, result: LibraryResult<T>): Promise<LibraryResult<T>> {
    if (!result.ok) {
      try {
        await this.deps.audit.log({ userId, action, result: "rejected", metadata: { reason: result.code } });
      } catch {
        /* the refusal stands */
      }
    }
    return result;
  }
}
