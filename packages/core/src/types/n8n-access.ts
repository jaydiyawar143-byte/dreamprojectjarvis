// ---------------------------------------------------------------------------
// n8n Phase B.3 — workflow self-service, access requests and assignments.
//
// THREE DIFFERENT THINGS. A grant (`N8nWorkflowGrant`) says what a member may do
// on the Organization's n8n. An ASSIGNMENT is an active row on one person's
// trigger allow-list (`N8nWorkflow`). A run's APPROVAL is the requester's own
// and is neither of those. A request is only a request: it assigns, grants and
// approves nothing.
//
// Every scope comes from the server (the connection's owner and the configured
// instance). Ids, a version marker, a display name: no URL, path or source.
// ---------------------------------------------------------------------------

import type { N8nConnectionScope } from "../n8n-workflow-identity.js";
import type { LibraryResult } from "../automation-library.js";
import type { TenantRole } from "./tenant.js";

export type N8nAccessRequestStatus = "PENDING" | "APPROVED" | "REJECTED";

export interface N8nAccessRequestRecord {
  id: string;
  tenantId: string;
  requesterId: string;
  requesterName: string;
  instanceKey: string;
  /** n8n's workflow id, as the Automation Library observed it. */
  entryId: string;
  versionId: string;
  workflowName: string;
  status: N8nAccessRequestStatus;
  createdAt: string;
  decidedAt: string | null;
  decidedById: string | null;
}

export interface N8nAssignmentRecord {
  assignmentId: string;
  userId: string;
  userName: string;
  name: string;
  /** "<instance key>:<n8n id>" */
  entryRef: string;
  versionId: string | null;
  assignedAt: string;
}

export interface N8nAccessActor {
  actorId: string;
  /** The roles that may do this, re-checked inside the write. */
  actorRoles: readonly TenantRole[];
}

export interface N8nAccessStore {
  /** One pending request per requester, connection, workflow and version. Audited. */
  createRequest(
    scope: N8nConnectionScope,
    input: { requesterId: string; entryId: string; versionId: string; workflowName: string }
  ): Promise<{ request: N8nAccessRequestRecord; existing: boolean }>;
  findRequest(scope: N8nConnectionScope, requestId: string): Promise<N8nAccessRequestRecord | null>;
  listRequests(
    scope: N8nConnectionScope,
    filter: { requesterId?: string; status?: N8nAccessRequestStatus }
  ): Promise<N8nAccessRequestRecord[]>;
  /** The decision, the assignment and the audit row in ONE transaction, only while PENDING. */
  approveRequest(
    scope: N8nConnectionScope,
    input: N8nAccessActor & { requestId: string; assigneeRoles: readonly TenantRole[]; webhookPath: string; name: string }
  ): Promise<"approved" | "not_pending" | "actor_not_allowed" | "requester_not_eligible" | "conflict">;
  rejectRequest(
    scope: N8nConnectionScope,
    input: N8nAccessActor & { requestId: string }
  ): Promise<"rejected" | "not_pending" | "actor_not_allowed">;
  /** An assignment to the actor's own account. Audited. */
  assignOwn(
    scope: N8nConnectionScope,
    input: N8nAccessActor & { entryId: string; versionId: string; webhookPath: string; name: string }
  ): Promise<"created" | "updated" | "unchanged" | "conflict" | "actor_not_allowed">;
  /** Active assignments on this connection; one person's when `userId` is given. */
  listAssignments(scope: N8nConnectionScope, userId?: string): Promise<N8nAssignmentRecord[]>;
  /** Deactivates the row and audits it. Run history is kept. */
  revokeAssignment(
    scope: N8nConnectionScope,
    input: N8nAccessActor & { assignmentId: string }
  ): Promise<"revoked" | "not_found" | "actor_not_allowed">;
  /** What an earlier row of this person's for this workflow already records, if one exists. */
  assignmentMetadata(
    scope: N8nConnectionScope,
    userId: string,
    entryId: string
  ): Promise<{ description: string | null; declaresInputs: boolean } | null>;
}

export interface N8nAvailableWorkflow {
  entryId: string;
  name: string;
  versionId: string;
  /** On the caller's allow-list at this version. */
  assigned: boolean;
  /** The caller's latest request for this version, if any. */
  requestStatus: N8nAccessRequestStatus | null;
}

export interface N8nAccessRequestView {
  requestId: string;
  workflowName: string;
  entryId: string;
  versionId: string;
  status: N8nAccessRequestStatus;
  requestedAt: string;
  decidedAt: string | null;
}

export interface N8nPendingRequestView extends N8nAccessRequestView {
  member: { userId: string; name: string };
  /** A hash of the instance, never its URL. */
  connectionId: string;
  description: string | null;
  inputContract: "declared" | "unknown";
  /** False when the library no longer shows the requested version: it cannot be approved. */
  versionCurrent: boolean;
}

export interface N8nAssignedWorkflow {
  assignmentId: string;
  name: string;
  versionId: string | null;
}

export interface N8nMemberAssignment extends N8nAssignedWorkflow {
  member: { userId: string; name: string };
  assignedAt: string;
}

/** What a confirmation named. When given, it must match what is stored, or nothing happens. */
export interface N8nAccessExpectation {
  workflowName?: string;
  memberName?: string;
}

/** The one port the page and chat reach workflow access through. */
export interface N8nWorkflowAccessPort {
  available(
    userId: string,
    options?: { search?: string }
  ): Promise<LibraryResult<{ connectionId: string; workflows: N8nAvailableWorkflow[]; truncated: boolean }>>;
  addOwn(
    userId: string,
    entryId: string,
    expected?: N8nAccessExpectation
  ): Promise<LibraryResult<{ entryId: string; versionId: string; workflowName: string; outcome: "created" | "updated" | "unchanged" }>>;
  request(
    userId: string,
    entryId: string
  ): Promise<LibraryResult<{ request: N8nAccessRequestView; existing: boolean }>>;
  mine(
    userId: string
  ): Promise<LibraryResult<{ requests: N8nAccessRequestView[]; workflows: N8nAssignedWorkflow[]; canExecute: boolean }>>;
  pending(userId: string): Promise<LibraryResult<{ requests: N8nPendingRequestView[] }>>;
  approve(
    userId: string,
    requestId: string,
    expected?: N8nAccessExpectation
  ): Promise<LibraryResult<{ requestId: string; outcome: "approved" | "already_approved"; memberCanExecute: boolean }>>;
  reject(
    userId: string,
    requestId: string,
    expected?: N8nAccessExpectation
  ): Promise<LibraryResult<{ requestId: string; outcome: "rejected" | "already_rejected" }>>;
  assignments(userId: string): Promise<LibraryResult<{ assignments: N8nMemberAssignment[] }>>;
  revoke(
    userId: string,
    assignmentId: string,
    expected?: N8nAccessExpectation
  ): Promise<LibraryResult<{ assignmentId: string; outcome: "revoked" }>>;
}

export const N8N_ACCESS_TOOL_IDS = {
  available: "n8n.access.available",
  add: "n8n.access.add",
  request: "n8n.access.request",
  mine: "n8n.access.mine",
  requests: "n8n.access.requests",
  review: "n8n.access.review",
  assignments: "n8n.access.assignments",
  revoke: "n8n.access.revoke",
} as const;
