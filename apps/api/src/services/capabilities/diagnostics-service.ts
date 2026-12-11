// ---------------------------------------------------------------------------
// Capability diagnostics (UEE Phase 1D) — the operator's read-only view of how
// this deployment's tool registry, agents and policies fit together.
//
// WHY IT EXISTS. "What can JARVIS do here?" had two answers and neither showed
// the wiring: `CapabilityService` (what THIS person can run now, by integration
// state) and the UEE-2 `CapabilityRegistry` (what the engine may consider,
// structurally). Chat deliberately gives a prose briefing with no ids or
// counts. An operator checking a deployment needs the ids, the agents that hold
// them, the execution kind, the approval rule and the reason something is not
// available, side by side — and needs to know which of those the code does not
// say, rather than have it guessed.
//
// WHO MAY ASK. Only an owner or admin of the Organization the operator recorded
// as owning the `deployment` connection. The decision is the one every shared
// connection uses (`SharedConnectionAccess.check(..., "diagnostics")`): the
// Organization comes from the owner record, the role from the caller's
// MEMBERSHIP, and `auth.role` is never read. Unassigned, invalid, not a member,
// member, viewer or a lookup that failed: refused, and the refusal is one fixed
// sentence that names no Organization and does not say which of those it was.
//
// WHAT IT IS NOT. Not an authority: nothing consults it to permit anything.
// Not an executor: it reads, and runs no tool. Not a second source of truth: it
// COMPOSES the two services above and the registrations, and adds no rule.
//
// TWO AXES, KEPT APART. `structural` is the UEE-2 answer (registered, valid,
// enabled, held by a running agent) and says nothing about a provider.
// `operator` is the REQUESTING operator's own integration state, from
// `CapabilityService.report(userId)`. It is not another user's, not the
// deployment's, and not a tenant's: the response says so.
//
// WHAT IS EXCLUDED, structurally and again by a filter: the caller's n8n
// workflows (the catalogue is built with no user id, so no workflow is read at
// all, and any workflow capability is dropped), account identifiers, tokens,
// credentials, environment values, other users' state. Every response field is
// written out below; no stored object is spread into one.
// ---------------------------------------------------------------------------

import {
  SHARED_INTEGRATION_CONNECTORS,
  isUsable,
  type AgentPolicy,
  type AuditLogger,
  type CapabilityAvailability,
  type CapabilityReport,
  type CapabilityView,
  type RejectedCapability,
} from "@jarvis/core";
import { sharedConnectionGrantsFor } from "@jarvis/security";
import {
  SHARED_ACCESS_UNVERIFIED,
  type SharedConnectionAccessPort,
} from "../tenancy/shared-connection-access.js";
import type { CapabilityCataloguePort } from "./capability-registry.js";
import type { ToolRegistryPort } from "./capability-service.js";

/** The connection this feature is authorized against. Not a request input. */
const DEPLOYMENT_CONNECTOR = SHARED_INTEGRATION_CONNECTORS.deployment;

/** The one sentence every refusal of a caller who is not the operator says. */
export const DIAGNOSTICS_NOT_AVAILABLE = "Capability diagnostics is not available to your account.";
const AUDIT_UNAVAILABLE = "Capability diagnostics could not be recorded, so nothing was shown.";

/** Written where a fact is not stated by the code, so nobody reads a blank as "none". */
export const UNKNOWN = "UNKNOWN" as const;
export const NOT_REPORTED = "NOT_REPORTED" as const;

export type DiagnosticsPermissionStatus =
  /** Usable, so the permission check passed. */
  | "GRANTED"
  /** Connected, but the provider has not granted what it needs. */
  | "MISSING"
  /** Nothing gates it: no integration stands behind it. */
  | "NOT_APPLICABLE"
  /** The operator's connection is not usable, so the scope was never evaluated. */
  | "NOT_EVALUATED"
  /** The operator's report does not carry this tool. */
  | typeof UNKNOWN;

export interface DiagnosticsToolRow {
  toolId: string;
  name: string;
  /** The tool's own declared risk. */
  risk: string;
  agents: {
    /** Agents this process actually constructed whose allowlist names the tool. */
    registered: string[];
    /** Every compiled-in policy whose allowlist names it, constructed or not. */
    policyDeclared: string[];
  };
  execution: {
    kind: string;
    origin: string;
  };
  approval: {
    /** The UEE derivation: the stricter of the tool's word and a holding agent's rule. */
    required: "required" | "not_required" | typeof UNKNOWN;
    /** What the tool itself declares, always known. */
    toolDeclaresApproval: boolean;
  };
  /** The UEE-2 structural answer. Not about any provider. */
  structural: {
    status: "available" | "unavailable" | typeof UNKNOWN;
    reason: string | null;
  };
  /** The REQUESTING operator's own state. Not another user's, not a tenant's. */
  operator: {
    availability: CapabilityAvailability | typeof NOT_REPORTED;
    permissionStatus: DiagnosticsPermissionStatus;
    access: "read" | "write" | typeof UNKNOWN;
    integration: string | null;
    reason: string | null;
    requiredAction: string | null;
  };
}

/** Reported by the capability report with no tool registered behind it. */
export interface DiagnosticsUnregisteredRow {
  id: string;
  label: string;
  integration: string | null;
  availability: CapabilityAvailability;
  access: "read" | "write";
  reason: string | null;
  requiredAction: string | null;
}

export interface DiagnosticsRejectedRow {
  id: string;
  reason: string;
  /** Which source offered it. */
  source: string;
  /** Every compiled-in policy that names it. */
  declaredBy: string[];
  /** Whether an agent this process constructed names it. */
  heldByRegisteredAgent: boolean;
}

export interface DiagnosticsSummary {
  /** Tools the registry holds in this process. */
  registeredTools: number;
  /** Capabilities in the operator's report, registered or not. */
  totalCapabilities: number;
  /** Of those, the ones backed by a registered tool. */
  registeredCapabilities: number;
  executable: number;
  requiresConfirmation: number;
  /** executable + requiresConfirmation. A capability is in one availability only. */
  usable: number;
  unavailable: number;
  planned: number;
  rejected: number;
  /** Tool rows where any of execution, approval, structural or operator state is not stated. */
  unknownMetadata: number;
}

export interface CapabilityDiagnostics {
  generatedAt: string;
  /** Said in the response so it cannot be read as the deployment's or a tenant's. */
  perspective: string;
  summary: DiagnosticsSummary;
  agents: Array<{ agentId: string; registered: boolean; policyToolCount: number }>;
  tools: DiagnosticsToolRow[];
  unregistered: DiagnosticsUnregisteredRow[];
  rejected: DiagnosticsRejectedRow[];
  /** What this view does not carry, so an absence is never read as "none". */
  notExposed: string[];
}

export type DiagnosticsOutcome =
  | { ok: true; data: CapabilityDiagnostics }
  | { ok: false; status: 403 | 503; code: "NOT_AVAILABLE" | "AUTHORIZATION_UNAVAILABLE" | "DIAGNOSTICS_UNAVAILABLE" | "AUDIT_UNAVAILABLE"; message: string };

export interface CapabilityDiagnosticsDeps {
  /** Absent: nothing can be authorized, so everything is refused. */
  access: SharedConnectionAccessPort | undefined;
  /** The operator's own report. */
  capabilities: { report(userId: string): Promise<CapabilityReport> };
  /** The UEE-2 catalogue. Asked with no user id, so no workflow is read. */
  catalogue: CapabilityCataloguePort;
  tools: ToolRegistryPort;
  /** Ids of the agents this process constructed, read at call time. */
  registeredAgentIds: () => readonly string[];
  /** Every compiled-in policy. */
  declaredPolicies: () => readonly Pick<AgentPolicy, "agentId" | "allowedTools">[];
  /** Absent: a diagnostics call cannot be recorded, so none is answered. */
  audit: AuditLogger | undefined;
  now?: () => Date;
}

const PERSPECTIVE =
  "Availability and permission status are for the requesting operator's own integration state only. " +
  "Structural availability is the deployment's. Neither describes another user or Organization.";

const NOT_EXPOSED: readonly string[] = [
  "Other users' integration state and permissions.",
  "A user's registered n8n workflows (names, ids, paths).",
  "Credentials, tokens, account identifiers and environment values.",
  "Execution kind, agents and approval for a tool the catalogue could not derive (shown as UNKNOWN).",
  "The approval rule for a registered tool no running agent holds (shown as UNKNOWN).",
];

const isWorkflowCapability = (id: string, kind?: string): boolean =>
  kind === "n8n_workflow" || id.startsWith("n8n.workflow:");

export class CapabilityDiagnosticsService {
  constructor(private readonly deps: CapabilityDiagnosticsDeps) {}

  /**
   * One diagnostics read for `userId`. The caller is the authenticated session's
   * user id and nothing else: there is no tenant, role or scope argument, so
   * no request input can widen what is read.
   */
  async run(userId: string, traceId?: string): Promise<DiagnosticsOutcome> {
    const denied = await this.authorize(userId);
    if (denied) return denied;

    let data: CapabilityDiagnostics;
    try {
      data = await this.build(userId);
    } catch {
      // The words of a failure are not for a diagnostics reader.
      return { ok: false, status: 503, code: "DIAGNOSTICS_UNAVAILABLE", message: "Capability diagnostics could not be read." };
    }

    // Recorded BEFORE it is shown. Counts only: never the response, never an id.
    if (!this.deps.audit) return this.auditRefusal();
    try {
      await this.deps.audit.log({
        userId,
        action: "capabilities.diagnostics",
        result: "success",
        ...(traceId ? { traceId } : {}),
        metadata: { ...data.summary },
      });
    } catch {
      return this.auditRefusal();
    }

    return { ok: true, data };
  }

  private auditRefusal(): DiagnosticsOutcome {
    return { ok: false, status: 503, code: "AUDIT_UNAVAILABLE", message: AUDIT_UNAVAILABLE };
  }

  /** Null when allowed. Every other path is a refusal, and says one of two fixed things. */
  private async authorize(userId: string): Promise<DiagnosticsOutcome | null> {
    if (typeof userId !== "string" || userId.trim().length === 0 || !this.deps.access) {
      return { ok: false, status: 503, code: "AUTHORIZATION_UNAVAILABLE", message: SHARED_ACCESS_UNVERIFIED };
    }

    let decision: Awaited<ReturnType<SharedConnectionAccessPort["check"]>>;
    try {
      decision = await this.deps.access.check(userId, DEPLOYMENT_CONNECTOR, "diagnostics");
    } catch {
      return { ok: false, status: 503, code: "AUTHORIZATION_UNAVAILABLE", message: SHARED_ACCESS_UNVERIFIED };
    }

    if (!decision.allowed) {
      if (decision.code === "AUTHORIZATION_UNAVAILABLE") {
        return { ok: false, status: 503, code: "AUTHORIZATION_UNAVAILABLE", message: SHARED_ACCESS_UNVERIFIED };
      }
      return { ok: false, status: 403, code: "NOT_AVAILABLE", message: DIAGNOSTICS_NOT_AVAILABLE };
    }

    // Asked again, from the reviewed grant table: an allow whose role does not
    // hold `shared:diagnostics` is not an allow.
    if (!sharedConnectionGrantsFor(decision.role).includes("shared:diagnostics")) {
      return { ok: false, status: 403, code: "NOT_AVAILABLE", message: DIAGNOSTICS_NOT_AVAILABLE };
    }
    return null;
  }

  private async build(userId: string): Promise<CapabilityDiagnostics> {
    const { deps } = this;
    const tools = deps.tools.getAll();
    const toolIds = new Set(tools.map((tool) => tool.id));

    // No user id: the catalogue reads no workflow at all.
    const catalogue = await deps.catalogue.catalogue("");
    const report = await deps.capabilities.report(userId);

    const registeredIds = new Set(deps.registeredAgentIds());
    const policies = deps.declaredPolicies();

    const declaredBy = (toolId: string): string[] =>
      policies.filter((policy) => policy.allowedTools.includes(toolId)).map((policy) => policy.agentId).sort();

    const available = new Map(
      catalogue.available.filter((d) => !isWorkflowCapability(d.id, d.kind)).map((d) => [d.id, d] as const)
    );
    const unavailable = new Map(
      catalogue.unavailable.filter((u) => !isWorkflowCapability(u.id, u.kind)).map((u) => [u.id, u] as const)
    );
    const reported = new Map<string, CapabilityView>(report.capabilities.map((c) => [c.id, c]));

    const rows: DiagnosticsToolRow[] = tools
      .map((tool): DiagnosticsToolRow => {
        const holders = declaredBy(tool.id);
        const descriptor = available.get(tool.id);
        const gone = unavailable.get(tool.id);
        const view = reported.get(tool.id);

        const structural: DiagnosticsToolRow["structural"] = descriptor
          ? { status: "available", reason: null }
          : gone
            ? { status: "unavailable", reason: gone.reason }
            : { status: UNKNOWN, reason: null };

        const kindSource = descriptor ?? gone;

        return {
          toolId: tool.id,
          name: tool.name,
          risk: tool.risk,
          agents: {
            registered: holders.filter((id) => registeredIds.has(id)),
            policyDeclared: holders,
          },
          execution: kindSource
            ? { kind: kindSource.kind, origin: kindSource.origin }
            : { kind: UNKNOWN, origin: UNKNOWN },
          approval: {
            required: descriptor ? descriptor.approval : UNKNOWN,
            toolDeclaresApproval: tool.requiresApproval,
          },
          structural,
          operator: {
            availability: view ? view.availability : NOT_REPORTED,
            permissionStatus: permissionStatusOf(view),
            access: view ? view.access : UNKNOWN,
            integration: view ? view.integration : null,
            reason: view ? view.reason : null,
            requiredAction: view ? view.requiredAction : null,
          },
        };
      })
      .sort((a, b) => a.toolId.localeCompare(b.toolId));

    const unregistered: DiagnosticsUnregisteredRow[] = report.capabilities
      .filter((c) => !c.registered)
      .map((c) => ({
        id: c.id,
        label: c.label,
        integration: c.integration,
        availability: c.availability,
        access: c.access,
        reason: c.reason,
        requiredAction: c.requiredAction,
      }))
      .sort((a, b) => a.id.localeCompare(b.id));

    // Rejected: what the catalogue refused (a policy naming an id no tool
    // registered, bad metadata, a duplicate), plus ids ONLY an agent this
    // process did not construct names — the catalogue never sees those.
    const rejectedById = new Map<string, DiagnosticsRejectedRow>();
    const addRejected = (id: string, reason: string, source: string): void => {
      const key = `${id}\u0000${reason}\u0000${source}`;
      if (rejectedById.has(key)) return;
      const holders = declaredBy(id);
      rejectedById.set(key, {
        id,
        reason,
        source,
        declaredBy: holders,
        heldByRegisteredAgent: holders.some((agentId) => registeredIds.has(agentId)),
      });
    };
    for (const entry of catalogue.rejected as readonly RejectedCapability[]) {
      if (entry.source === "n8n_allowlist" || isWorkflowCapability(entry.id)) continue;
      addRejected(entry.id, entry.reason, entry.source);
    }
    for (const policy of policies) {
      if (registeredIds.has(policy.agentId)) continue;
      for (const id of policy.allowedTools) {
        if (!toolIds.has(id)) addRejected(id, "not_registered", "agent_allowlist");
      }
    }
    const rejected = [...rejectedById.values()].sort(
      (a, b) => a.id.localeCompare(b.id) || a.reason.localeCompare(b.reason) || a.source.localeCompare(b.source)
    );

    const summary: DiagnosticsSummary = {
      registeredTools: tools.length,
      totalCapabilities: report.summary.total,
      registeredCapabilities: report.capabilities.filter((c) => c.registered).length,
      executable: report.summary.executable,
      requiresConfirmation: report.summary.requiresConfirmation,
      usable: report.summary.executable + report.summary.requiresConfirmation,
      unavailable: report.summary.unavailable,
      planned: report.summary.planned,
      rejected: rejected.length,
      unknownMetadata: rows.filter(hasUnknown).length,
    };

    return {
      generatedAt: (deps.now?.() ?? new Date()).toISOString(),
      perspective: PERSPECTIVE,
      summary,
      agents: policies
        .map((policy) => ({
          agentId: policy.agentId,
          registered: registeredIds.has(policy.agentId),
          policyToolCount: policy.allowedTools.length,
        }))
        .sort((a, b) => a.agentId.localeCompare(b.agentId)),
      tools: rows,
      unregistered,
      rejected,
      notExposed: [...NOT_EXPOSED],
    };
  }
}

function permissionStatusOf(view: CapabilityView | undefined): DiagnosticsPermissionStatus {
  if (!view) return UNKNOWN;
  if (view.integration === null) return "NOT_APPLICABLE";
  if (view.availability === "PERMISSION_MISSING") return "MISSING";
  if (isUsable(view.availability)) return "GRANTED";
  return "NOT_EVALUATED";
}

function hasUnknown(row: DiagnosticsToolRow): boolean {
  return (
    row.execution.kind === UNKNOWN ||
    row.approval.required === UNKNOWN ||
    row.structural.status === UNKNOWN ||
    row.operator.availability === NOT_REPORTED
  );
}
