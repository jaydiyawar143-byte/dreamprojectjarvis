// ---------------------------------------------------------------------------
// N8nDiscoveryService — "which n8n workflows can this person run?", answered
// from what JARVIS is actually authorized to run, in the discovery states of
// `@jarvis/core`.
//
// REUSE, NOT DUPLICATION. A workflow becomes runnable only by being on the
// caller's own allow-list (`N8nWorkflow`), added through the Automation
// Library's approval flow. That allow-list is the authority for `n8n.trigger`,
// so it is also the source for discovery: what is listed here is exactly what
// the trigger will accept, and nothing the trigger would refuse. What the n8n
// INSTANCE contains (the library's observed catalog) stays the Automation
// Library's job — Organization-owned, bounded and resumable — and is not
// re-read here; this service lists nothing from n8n. The one request it can
// cause is the connection check its provider is given, once per discovery.
//
// HOSTING-INDEPENDENT. How the connection exists — a customer's own instance
// today, one JARVIS runs for them later — is the `N8nConnectionProvider`'s
// business. This service only asks it for the caller's STANDING (is it set up,
// usable, answering, permitted) and a connection reference, and builds the same
// result either way. The deployment's single connection is one provider; a
// hosted connection is another; neither is hardcoded into the engine, and
// neither can widen what the allow-list says.
//
// FAIL CLOSED, AND HONEST. A read that fails is DISCOVERY_FAILED, never an empty
// list. Not knowing whether the caller may see a connection is a refusal, not a
// yes. Nothing here carries a credential, a URL, a webhook path or workflow
// source: the summary type has nowhere to put them.
// ---------------------------------------------------------------------------

import { inspectN8nConfig } from "@jarvis/n8n";
import {
  N8N_DISCOVERY_MAX,
  N8N_DISCOVERY_MESSAGES,
  UNKNOWN_INPUT_CONTRACT,
  type N8nConnectionRef,
  type N8nDiscoveryResult,
  type N8nDiscoveryState,
  type N8nInputContract,
  type N8nWorkflowSummary,
  SHARED_INTEGRATION_CONNECTORS,
  parseInputContract,
  parseWorkflowMetadataPatch,
  isWorkflowBoundTo,
  n8nEntryIdOfRef,
  workflowReview,
  N8N_REVIEW_NOTES,
  type LibraryTriggerTargetSource,
  type N8nConnectionScope,
  type N8nGrantReader,
  type N8nVersionObserver,
  type N8nWorkflowRecord,
} from "@jarvis/core";
import { n8nWorkflowPermissions } from "@jarvis/security";
import type { N8nDiscoveryPort, N8nInputContractSource, N8nRunGuard } from "@jarvis/tools";
import type { SharedConnectionAccessPort } from "./tenancy/shared-connection-access.js";

/** How a connection stands for ONE caller, read now. */
export interface N8nConnectionStanding {
  connection: N8nConnectionRef;
  /** Whether the connection's settings exist and validate. */
  config: "NOT_CONFIGURED" | "INVALID" | "VALID";
  /** Whether it answered a check made for THIS request. UNKNOWN when no check could be made. */
  reachability: "REACHABLE" | "UNREACHABLE" | "UNKNOWN";
  /** Whether THIS caller may see it. */
  access: "ALLOWED" | "DENIED";
  /** Whether THIS caller may ask to run through it. Seeing does not grant it. */
  canExecute?: boolean;
  /** Phase B.2 — the Organization and instance a listed workflow must be bound to. */
  scope?: N8nConnectionScope | null;
}

/** Where connections come from. The customer's own instance and a hosted one both implement this. */
export interface N8nConnectionProvider {
  standingFor(userId: string): Promise<N8nConnectionStanding>;
}

/** One registered workflow as the service reads it. Stored metadata arrives unvalidated. */
export interface RegisteredWorkflowRow {
  id: string;
  name: string;
  isActive: boolean;
  description?: string | null;
  inputContract?: unknown;
  tenantId?: string | null;
  instanceKey?: string | null;
  libraryEntryRef?: string | null;
  libraryVersionId?: string | null;
  metadataVersionId?: string | null;
  observedVersionId?: string | null;
}

/** The caller's own registered workflows. The narrowest read the service needs. */
export interface RegisteredWorkflowReader {
  listWorkflowsForUser(userId: string): Promise<RegisteredWorkflowRow[]>;
}

/** Phase B.2 — where grants are read and which instance they are for. Absent: owners and admins only. */
export interface N8nAccessOptions {
  grants?: N8nGrantReader;
  instanceKey?: string | null;
}

export interface DeploymentConnectionOptions extends N8nAccessOptions {
  /**
   * The one shared-connection check: who the caller is to the Organization that
   * owns n8n. Absent: nobody is allowed.
   */
  access?: SharedConnectionAccessPort;
  /**
   * One lightweight read of the instance, made now. Called at most once per
   * standing, and only for an allowed caller and a valid configuration.
   */
  probe?: () => Promise<boolean>;
  /** Overrides the environment inspected. Tests only. */
  env?: NodeJS.ProcessEnv;
}

const N8N_REST = SHARED_INTEGRATION_CONNECTORS.n8n;

/**
 * The deployment's own n8n connection, which a customer connected themselves
 * (`customer_owned`). It belongs to the Organization the operator recorded: a
 * caller outside it — or anybody, while none is recorded — is DENIED and learns
 * nothing about how it is set up. A permission that cannot be read throws.
 */
export class DeploymentN8nConnectionProvider implements N8nConnectionProvider {
  constructor(private readonly options: DeploymentConnectionOptions = {}) {}

  async standingFor(userId: string): Promise<N8nConnectionStanding> {
    const connection: N8nConnectionRef = { kind: "customer_owned", ref: "deployment" };
    // A denied standing says nothing about configuration or reachability.
    const denied: N8nConnectionStanding = { connection, config: "NOT_CONFIGURED", reachability: "UNKNOWN", access: "DENIED", canExecute: false };

    const access = this.options.access;
    if (!access) return denied;
    // Throws when it cannot be read; null for anyone outside the Organization.
    const permitted = await n8nConnectionAccess(access, this.options).standing(userId);
    if (!permitted?.read) return denied;

    const state = inspectN8nConfig(this.options.env).state;
    const config = state === "VALID" ? "VALID" : state === "INVALID" || state === "PARTIAL" ? "INVALID" : "NOT_CONFIGURED";

    let reachability: N8nConnectionStanding["reachability"] = "UNKNOWN";
    if (config === "VALID" && this.options.probe) {
      try {
        reachability = (await this.options.probe()) ? "REACHABLE" : "UNREACHABLE";
      } catch {
        reachability = "UNREACHABLE";
      }
    }
    return { connection, config, reachability, access: "ALLOWED", canExecute: permitted.execute, scope: permitted.scope };
  }
}

/**
 * The questions a surface asks about the n8n connection. The membership role
 * comes from the one shared-connection reader and the role table; what a member
 * or viewer was granted is read now, for that Organization and instance. Nothing
 * is cached, so a revocation holds for the next question.
 */
export function n8nConnectionAccess(access: SharedConnectionAccessPort, options: N8nAccessOptions = {}) {
  async function standing(userId: string): Promise<{ read: boolean; execute: boolean; scope: N8nConnectionScope | null } | null> {
    const decision = await access.check(userId, N8N_REST, "read");
    if (!decision.allowed) {
      if (decision.code === "AUTHORIZATION_UNAVAILABLE") throw new Error("n8n access could not be checked");
      return null;
    }
    const scope = options.instanceKey ? { tenantId: decision.tenantId, instanceKey: options.instanceKey } : null;
    const byRole = n8nWorkflowPermissions(decision.role, []);
    if (byRole.execute || !scope || !options.grants) return { ...byRole, scope };
    return { ...n8nWorkflowPermissions(decision.role, await options.grants.listUserGrants(scope, userId)), scope };
  }
  return {
    standing,
    canRead: async (userId: string) => (await standing(userId))?.read === true,
    canExecute: async (userId: string) => (await standing(userId))?.execute === true,
  };
}

export type N8nConnectionAccess = ReturnType<typeof n8nConnectionAccess>;

/**
 * The workflow reader an agent or catalogue is handed: nothing is read before
 * the caller may see it, and only rows bound to the current connection.
 */
export function authorizedWorkflowReader<T extends { tenantId?: string | null; instanceKey?: string | null }>(
  reader: { listWorkflowsForUser(userId: string): Promise<T[]> },
  access: SharedConnectionAccessPort,
  options: N8nAccessOptions = {}
): { listWorkflowsForUser(userId: string): Promise<T[]> } {
  return {
    async listWorkflowsForUser(userId: string) {
      const standing = await n8nConnectionAccess(access, options).standing(userId);
      if (!standing?.read) throw new Error("n8n workflows are not available to this account");
      return (await reader.listWorkflowsForUser(userId)).filter((row) => isWorkflowBoundTo(row, standing.scope));
    },
  };
}

const NOT_LINKED = "This workflow is not linked to the current n8n connection. An owner or admin has to approve it again from the Automation Library.";
const CHANGED = "This workflow changed in n8n since it was approved. An owner or admin has to approve it again.";
const CONTRACT_OUTDATED = "Its declared inputs were written for an earlier version. An owner or admin has to confirm them first.";
const UNCONFIRMED = "The workflow's current version could not be confirmed with n8n.";

/**
 * Phase B.2 — whether one registered workflow may be sent to the current
 * instance. `check` asks n8n for the workflow's version (the same narrow read an
 * allow-list approval makes: the version and webhook fields, nothing returned or
 * logged); `recheck` reads only what the server holds. A version that cannot be
 * confirmed is a refusal.
 */
export function n8nRunGuard(deps: {
  workflows: { findWorkflowForUser(userId: string, workflowId: string): Promise<N8nWorkflowRecord | null> };
  observer: N8nVersionObserver;
  access: N8nConnectionAccess;
  versions: LibraryTriggerTargetSource | null;
}): N8nRunGuard {
  const no = (reason: string) => ({ ok: false as const, reason });

  async function judge(userId: string, row: N8nWorkflowRecord) {
    const scope = (await deps.access.standing(userId))?.scope;
    if (!isWorkflowBoundTo(row, scope)) return no(NOT_LINKED);
    const review = workflowReview(row);
    if (review.workflowChanged) return no(CHANGED);
    if (review.contractOutdated) return no(CONTRACT_OUTDATED);
    return { ok: true as const, scope: scope! };
  }

  return {
    async check(userId, workflow) {
      const held = await judge(userId, workflow);
      if (!held.ok) return held;
      const entryId = n8nEntryIdOfRef(workflow.libraryEntryRef, held.scope.instanceKey);
      if (!entryId || !deps.versions) return no(UNCONFIRMED);
      const read = await deps.versions.fetchTriggerTarget(entryId).catch(() => null);
      const seen = read?.ok ? read.target.versionId : null;
      if (!seen) return no(UNCONFIRMED);
      if (seen !== workflow.libraryVersionId) {
        // Remembered so listings say so. The refusal does not depend on it.
        await deps.observer.recordObservedVersion(userId, workflow.id, seen).catch(() => undefined);
        return no(CHANGED);
      }
      return { ok: true };
    },
    async recheck(userId, workflow) {
      const row = await deps.workflows.findWorkflowForUser(userId, workflow.id);
      if (!row) return no("This workflow is no longer on your allow-list.");
      if (row.webhookPath !== workflow.webhookPath || row.libraryVersionId !== workflow.libraryVersionId) return no(CHANGED);
      const held = await judge(userId, row);
      return held.ok ? { ok: true } : held;
    },
  };
}

/** A stored contract, validated again: null when the row holds something that is not one. */
function storedContract(value: unknown): N8nInputContract | null {
  return value === null || value === undefined ? UNKNOWN_INPUT_CONTRACT : parseInputContract(value);
}

/** A stored description, held to the same rules as a new one. */
function storedDescription(value: unknown): string | null {
  const parsed = parseWorkflowMetadataPatch({ description: value ?? null });
  return parsed.ok ? (parsed.patch.description ?? null) : null;
}

/**
 * What each registered workflow was declared to take, read from its row. None
 * declared is UNKNOWN. A row holding something unreadable THROWS, so the trigger
 * sends nothing rather than treating a broken declaration as no declaration.
 */
export function storedInputContracts(reader: {
  findWorkflowForUser(userId: string, workflowId: string): Promise<{ inputContract?: unknown } | null>;
}): N8nInputContractSource {
  return {
    async contractFor(userId, workflowId) {
      const row = await reader.findWorkflowForUser(userId, workflowId);
      const contract = storedContract(row?.inputContract);
      if (!contract) throw new Error("the stored input contract is not valid");
      return contract;
    },
  };
}

export interface N8nDiscoveryDeps {
  connections: N8nConnectionProvider;
  workflows: RegisteredWorkflowReader;
  contracts?: N8nInputContractSource;
  /** Phase B.2 — the version the Automation Library last saw, when it can say. Reads no n8n. */
  catalogVersion?: (scope: N8nConnectionScope, row: RegisteredWorkflowRow) => Promise<string | null>;
}

export class N8nDiscoveryService implements N8nDiscoveryPort {
  constructor(private readonly deps: N8nDiscoveryDeps) {}

  async discover(userId: string, options: { limit: number }): Promise<N8nDiscoveryResult> {
    const unreadable = (connection: N8nConnectionRef): N8nDiscoveryResult => this.said("DISCOVERY_FAILED", connection);

    // The caller's standing first. A standing that cannot be read is a failed
    // discovery — not "no access" and certainly not "all clear".
    let standing: N8nConnectionStanding;
    try {
      standing = await this.deps.connections.standingFor(userId);
    } catch {
      return unreadable({ kind: "customer_owned", ref: "unknown" });
    }
    const connection = standing.connection;

    // Permission before configuration: a caller who may not see the connection
    // is told nothing about how it is set up.
    if (standing.access !== "ALLOWED") return this.said("PERMISSION_DENIED", connection);
    if (standing.config === "NOT_CONFIGURED") return this.said("NOT_CONFIGURED", connection);
    if (standing.config === "INVALID") return this.said("INVALID_CONFIGURATION", connection);
    if (standing.reachability === "UNREACHABLE") return this.said("UNAVAILABLE", connection);

    const canExecute = typeof standing.canExecute === "boolean" ? { canExecute: standing.canExecute } : {};

    let rows: RegisteredWorkflowRow[];
    try {
      rows = await this.deps.workflows.listWorkflowsForUser(userId);
    } catch {
      return unreadable(connection);
    }

    // Phase B.2 — only rows bound to this Organization and instance. The rest are
    // counted, never listed and never assumed to belong here.
    const bound = rows.filter((row) => isWorkflowBoundTo(row, standing.scope));
    const needsReapproval = rows.length > bound.length ? { needsReapproval: rows.length - bound.length } : {};
    rows = bound;

    if (rows.length === 0) {
      return { state: "NO_WORKFLOWS", connection, message: N8N_DISCOVERY_MESSAGES.NO_WORKFLOWS, workflows: [], total: 0, truncated: false, ...canExecute, ...needsReapproval };
    }

    const limit = Math.min(Math.max(Math.trunc(options.limit) || N8N_DISCOVERY_MAX, 1), N8N_DISCOVERY_MAX);
    const sorted = [...rows].sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
    const page = sorted.slice(0, limit);

    const summaries: N8nWorkflowSummary[] = [];
    for (const row of page) {
      // From the row already read, unless another source was supplied. A
      // contract that cannot be read is NOT invented: the workflow is listed
      // with its inputs unknown, and `n8n.trigger` refuses to send without a
      // readable one.
      let inputs: N8nInputContract = storedContract(row.inputContract) ?? UNKNOWN_INPUT_CONTRACT;
      if (this.deps.contracts) {
        try {
          inputs = await this.deps.contracts.contractFor(userId, row.id);
        } catch {
          inputs = UNKNOWN_INPUT_CONTRACT;
        }
      }
      let catalog: string | null = null;
      if (this.deps.catalogVersion) {
        // Not knowing is not evidence of a change; a run asks n8n itself.
        catalog = await this.deps.catalogVersion(standing.scope!, row).catch(() => null);
      }
      // What was written for another version is kept in the row, not presented as current.
      const review = workflowReview(row, catalog);
      const notes: string[] = [
        review.workflowChanged ? N8N_REVIEW_NOTES.workflowChanged : null,
        review.contractOutdated ? N8N_REVIEW_NOTES.contractOutdated : null,
        review.metadataOutdated && row.description ? N8N_REVIEW_NOTES.descriptionOutdated : null,
      ].flatMap((note) => (note ? [note] : []));
      const blocked = review.workflowChanged || review.contractOutdated;
      const stale = blocked || review.metadataOutdated;
      summaries.push({
        workflowId: row.id,
        name: row.name,
        active: row.isActive,
        description: stale ? null : storedDescription(row.description),
        trigger: "webhook",
        inputs: blocked ? UNKNOWN_INPUT_CONTRACT : inputs,
        ...(notes.length ? { review: notes.join(" ") } : {}),
        ...(blocked ? { runnable: false } : {}),
      });
    }

    return {
      state: "WORKFLOWS_AVAILABLE",
      connection,
      message: N8N_DISCOVERY_MESSAGES.WORKFLOWS_AVAILABLE,
      workflows: summaries,
      total: rows.length,
      truncated: rows.length > summaries.length,
      ...canExecute,
      ...needsReapproval,
    };
  }

  private said(state: Exclude<N8nDiscoveryState, "NO_WORKFLOWS" | "WORKFLOWS_AVAILABLE">, connection: N8nConnectionRef): N8nDiscoveryResult {
    return { state, connection, message: N8N_DISCOVERY_MESSAGES[state] };
  }
}
