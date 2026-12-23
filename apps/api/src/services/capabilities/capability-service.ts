// ---------------------------------------------------------------------------
// CapabilityService — answers "what can you do?" from the running system.
//
// THE BUG THIS REPLACES. The question used to be answered by the fallback
// agent's system prompt, which said "you have direct access to the user's Meta
// Ads account". So the answer was a Meta Ads feature list on every deployment,
// regardless of what was registered, connected or permitted — and it listed
// Gmail actions on a server with no Google OAuth client, because a prompt
// cannot know that and was never asked to.
//
// So nothing here is written down as a feature. Every capability is DERIVED:
//
//   tool registry        -> is a tool actually registered in this process?
//   agent policy         -> is any agent permitted to call it?
//   integration state    -> is the provider connected, for THIS user?
//   granted permissions  -> has the provider actually granted the scope?
//   the tool's own risk  -> does running it stop for a confirmation?
//
// A capability that is registered but whose provider is disconnected is
// reported as NOT_CONNECTED with the reason and the required action. It is
// never reported as something JARVIS can do.
//
// IDENTIFIERS ARE MASKED HERE, at the point of construction, not by the caller.
// `account` on the returned view is already `act_2478••••••1624`; there is no
// path through this service that emits a full one, which is stronger than
// asking every caller to remember.
// ---------------------------------------------------------------------------

import {
  CAPABILITY_AVAILABILITY_ORDER,
  describeCapability,
  groupForToolId,
  plannedCapabilities,
  maskEmail,
  maskIdentifier,
  INTEGRATION_CATALOG,
  GOOGLE_SERVICES,
  isUsable,
  type CapabilityAvailability,
  type CapabilityGroup,
  type CapabilityReport,
  type CapabilitySummary,
  type CapabilityView,
  type IntegrationCapabilityView,
  type IntegrationView,
  type PermissionReport,
  type PermissionView,
  type ITool,
} from "@jarvis/core";
import { policiesOfRegisteredAgents } from "./capability-registry.js";

/** The subset of ToolRegistry this service needs. Narrow, so tests can fake it. */
export interface ToolRegistryPort {
  getAll(): ITool[];
}

/**
 * Per-user integration state, read through the SAME service the Integration
 * Center and the JARVIS integration tools use.
 *
 * Passed as a port rather than the concrete class so capability discovery has
 * no way to reach a provider or a credential of its own — it can only ask the
 * one component that is allowed to.
 */
export interface IntegrationStateReader {
  /** Every integration's real state for one user, or null when unavailable. */
  listIntegrations(userId: string): Promise<IntegrationView[] | null>;
}

export interface CapabilityDeps {
  toolRegistry: ToolRegistryPort;
  integrations: IntegrationStateReader;
  /**
   * Tool ids an agent REGISTERED in this process is allowed to call. A
   * registered tool no registered agent grants is unreachable, and reporting it
   * as a capability would promise something no conversation can actually
   * trigger. A function is read each time a report is built, because agents
   * register after this service is constructed (`allowedToolIdsOfRegisteredAgents`).
   */
  allowedToolIds: ReadonlySet<string> | (() => ReadonlySet<string>);
  /**
   * S8.7 — what a tool's runtime has observed since it was registered, read
   * only: fixed wording for a tool that is unavailable right now, or null. It
   * can only take a usable capability away — never make one usable, never add
   * one. Absent: presentation is exactly as before.
   */
  runtimeUnavailable?: (toolId: string) => { reason: string; requiredAction: string } | null;
}

/**
 * The tool ids the agents registered in this process may call: the union of
 * their policies' allowlists. An agent with a compiled-in policy and no
 * registration holds nothing, and an agent registered with no policy grants
 * nothing (`policiesOfRegisteredAgents`, the same reading the UEE-2 catalogue
 * uses). Null — no agent registry yet — is no agents.
 */
export function allowedToolIdsOfRegisteredAgents(
  agents: Parameters<typeof policiesOfRegisteredAgents>[0] | null
): ReadonlySet<string> {
  if (!agents) return new Set();
  return new Set(policiesOfRegisteredAgents(agents).flatMap((policy) => [...policy.allowedTools]));
}

// ---------------------------------------------------------------------------

/** How an integration's state translates into a capability's availability. */
function availabilityFromIntegration(
  integration: IntegrationView | undefined,
  writesExternally: boolean
): { availability: CapabilityAvailability; reason: string | null; requiredAction: string | null } {
  if (!integration) {
    return {
      availability: "NOT_CONFIGURED",
      reason: "This deployment has no configuration for the provider behind this capability.",
      requiredAction: "Ask an administrator to configure it on the server.",
    };
  }

  switch (integration.connection) {
    case "DISABLED":
      return {
        availability: "DISABLED",
        reason: `${integration.name} is switched off. Its credentials are kept.`,
        requiredAction: `Enable ${integration.name} in the Integration Center, or say "${integration.name} enable karo".`,
      };

    case "NEEDS_REAUTH":
      return {
        availability: "NEEDS_REAUTH",
        reason: `${integration.name} authorization has expired or been revoked by the provider.`,
        requiredAction: `Reauthorize ${integration.name} — a retry cannot fix a grant that no longer exists.`,
      };

    case "NOT_CONNECTED":
      return {
        availability: "NOT_CONNECTED",
        reason:
          integration.configKind === "oauth"
            ? `${integration.name} is not connected. ${integration.detail}`
            : `${integration.name} is not configured. ${integration.detail}`,
        requiredAction:
          integration.configKind === "oauth"
            ? `Connect your ${integration.name} account, then this becomes available.`
            : integration.configKind === "server-managed"
              ? `Set ${integration.name}'s server environment variables and restart.`
              : `Save ${integration.name} credentials in the Integration Center.`,
      };

    case "PARTIAL":
      return {
        availability: "NOT_CONNECTED",
        reason: `${integration.name} is only partially configured. Missing: ${
          integration.missingConfig.length > 0 ? integration.missingConfig.join(", ") : "some settings"
        }.`,
        requiredAction: `Complete ${integration.name}'s configuration.`,
      };

    case "CONNECTED":
    default:
      // Connected is necessary but not sufficient: a write still stops for a
      // confirmation, and that is a capability fact the user should see up
      // front rather than discovering at execution time.
      return writesExternally
        ? { availability: "REQUIRES_CONFIRMATION", reason: null, requiredAction: null }
        : { availability: "EXECUTABLE", reason: null, requiredAction: null };
  }
}

/**
 * Whether the granted permissions cover a capability.
 *
 * Reads GRANTED permissions, never the ones this build knows how to request.
 * That distinction is the whole reason a disconnected Google stopped reporting
 * Gmail access as available.
 */
function permissionGap(
  integration: IntegrationView | undefined,
  access: "read" | "write"
): string | null {
  if (!integration || integration.connection !== "CONNECTED") return null;

  const relevant = integration.permissions.filter((p) => p.access === access);
  if (relevant.length === 0) return null;
  if (relevant.some((p) => p.granted)) return null;

  return access === "write"
    ? `${integration.name} is connected, but no write permission has been granted.`
    : `${integration.name} is connected, but the required read permission has not been granted.`;
}

/**
 * Whether the granted scopes cover one Google SUB-SERVICE.
 *
 * "Google is connected" is not "Gmail is authorized". A user can connect Google
 * for Ads alone — the progressive-consent model makes that the DEFAULT — and a
 * Gmail read on that connection returns 403. Reporting `gmail.listUnread` as
 * executable because the Google integration is connected would be exactly the
 * over-claim Phase 12 has to avoid.
 *
 * The check reads the integration's GRANTED permissions, which for Google are
 * derived from the scopes Google actually returned (`describeScope` tags each
 * with its service). A requested-but-not-granted service is therefore invisible
 * here, which is the correct reading.
 */
function googleServiceGap(
  integration: IntegrationView | undefined,
  service: "gmail" | "drive" | "calendar" | "analytics" | "ads",
  /**
   * Which access level the capability needs.
   *
   * A Phase 13 planner needs the WRITE scope. Checking the read scope for it
   * would report "prepare a draft" as available on a read-only connection,
   * and the plan would then be refused after the user had already asked for
   * it — the failure arriving one step too late.
   */
  access: "read" | "write" = "read"
): { reason: string; requiredAction: string } | null {
  if (!integration || integration.connection !== "CONNECTED") return null;

  const label =
    service === "ads" ? "Google Ads" : service.charAt(0).toUpperCase() + service.slice(1);

  const granted = integration.permissions.some(
    (p) => p.granted && p.service === service && p.access === access
  );
  if (granted) return null;

  return {
    reason: `Your Google account is connected, but ${access} access to ${label} was not granted.`,
    // Explicit about the mechanism: this system never widens a grant silently.
    // And explicit that this is a PERMISSION, not an action approval: approving
    // a request later does not grant a scope Google never gave.
    requiredAction: `Reconnect Google and approve ${access} access for ${label} on Google's consent screen. This is a permission to grant, not an action approval.`,
  };
}

/** A label that says "needs approval" is wrong for a capability blocked by a missing permission. */
function withoutApprovalSuffix(label: string): string {
  return label.replace(/\s*\(needs approval\)\s*$/i, "");
}

/**
 * Which advertising sources a marketing report could draw figures from right
 * now, said in one sentence. Generating the report is an internal JARVIS
 * operation either way; what varies is whether it contains advertising data.
 * Derived from the same integration state as everything else here: a source is
 * named only if its provider is connected AND its read tool is registered (Meta)
 * or its read scope was granted (Google Ads).
 */
function reportSourcesSentence(
  byId: Map<string, IntegrationView>,
  registeredIds: ReadonlySet<string>,
  stateUnavailable: boolean
): string {
  if (stateUnavailable) {
    return "Saves a report inside JARVIS; which advertising sources are connected could not be checked just now, so advertising figures are not guaranteed.";
  }
  const sources: string[] = [];
  if (byId.get("meta")?.connection === "CONNECTED" && registeredIds.has("meta.insights")) sources.push("Meta Ads");
  const google = byId.get("google");
  if (google?.connection === "CONNECTED" && google.permissions.some((p) => p.granted && p.service === "ads" && p.access === "read")) {
    sources.push("Google Ads");
  }
  if (sources.length === 0) {
    return "Saves a report inside JARVIS; no advertising source is connected, so it would not include advertising figures.";
  }
  const missing = ["Meta Ads", "Google Ads"].filter((s) => !sources.includes(s));
  return missing.length === 0
    ? `Saves a report inside JARVIS with advertising figures from ${sources.join(" and ")}.`
    : `Saves a report inside JARVIS with advertising figures from ${sources.join(" and ")} only; ${missing.join(" and ")} would not be included.`;
}

export class CapabilityService {
  constructor(private readonly deps: CapabilityDeps) {}

  /**
   * The full capability report for one user.
   *
   * Always returns something usable: if integration state cannot be read, every
   * integration-gated capability degrades to NOT_CONFIGURED with that stated,
   * rather than the whole report failing. A capability question answered
   * partially is far better than an error, and silently reporting them as
   * available would be the one unacceptable outcome.
   */
  async report(userId: string): Promise<CapabilityReport> {
    const read = await this.deps.integrations.listIntegrations(userId);
    const stateUnavailable = read === null || read === undefined;
    const integrations = read ?? [];
    const byId = new Map<string, IntegrationView>(integrations.map((i) => [i.id, i]));

    const capabilities: CapabilityView[] = [];
    const allowedToolIds =
      typeof this.deps.allowedToolIds === "function" ? this.deps.allowedToolIds() : this.deps.allowedToolIds;

    // --- registered tools ---------------------------------------------------
    const registeredTools = this.deps.toolRegistry.getAll();
    const registeredToolIds: ReadonlySet<string> = new Set(
      registeredTools.filter((t) => allowedToolIds.has(t.id)).map((t) => t.id)
    );
    for (const tool of registeredTools) {
      // A registered tool no agent may call cannot be triggered by any
      // conversation, so listing it would promise something unreachable.
      if (!allowedToolIds.has(tool.id)) continue;

      // Integration management is how you FIX a disconnected provider. Listing
      // it as a capability is correct and useful, but it is never gated on the
      // integration it manages — otherwise "connect Google" would report itself
      // as unavailable because Google is not connected.
      const isManagement = tool.id.startsWith("integration.");

      const meta = describeCapability(tool.id, tool.description);

      // Phase 13 planners are LOW_IMPACT — planning really does write nothing
      // outside JARVIS — so the risk check alone would report them EXECUTABLE,
      // which would read as "JARVIS can send email on request". It cannot: the
      // plan stops at a human. Treated as an external write for reporting, so
      // it surfaces as REQUIRES_CONFIRMATION.
      const isWritePlanner = tool.id.startsWith("google.plan.");

      const writesExternally =
        isWritePlanner ||
        tool.risk === "EXTERNAL_SIDE_EFFECT" ||
        tool.risk === "HIGH_IMPACT" ||
        tool.risk === "FINANCIAL";
      // A write that lands only in JARVIS's own store (a campaign workspace, a
      // content item, a task) is still a write — it must not be reported as a
      // read — but it reaches no provider and needs no approval. Kept apart from
      // `writesExternally`, which alone drives approval and permission gating.
      const internalWrite = !writesExternally && tool.requiredPermissions.includes("write");
      const access: "read" | "write" = writesExternally ? "write" : internalWrite ? "write" : "read";
      const gateAccess: "read" | "write" = writesExternally ? "write" : "read";

      let availability: CapabilityAvailability;
      let reason: string | null;
      let requiredAction: string | null;

      if (isManagement || meta.integration === null) {
        // Ungated. Only its own risk decides whether it needs confirmation.
        availability = writesExternally ? "REQUIRES_CONFIRMATION" : "EXECUTABLE";
        reason = null;
        requiredAction = null;
      } else {
        const integration = byId.get(meta.integration);
        const derived = availabilityFromIntegration(integration, writesExternally);
        availability = derived.availability;
        reason = derived.reason;
        requiredAction = derived.requiredAction;

        // Connected but unscoped is its own state, distinct from disconnected.
        //
        // The Google sub-service check runs FIRST and is the more specific one:
        // a Gmail read on an Ads-only connection must say "Gmail access was not
        // granted", not the generic "no read permission" — the remedies differ
        // (reconnect WITH Gmail, versus grant a permission that may not exist).
        if (isUsable(availability)) {
          const serviceGap = meta.googleService
            ? googleServiceGap(integration, meta.googleService, isWritePlanner ? "write" : "read")
            : null;

          if (serviceGap) {
            availability = "PERMISSION_MISSING";
            reason = serviceGap.reason;
            requiredAction = serviceGap.requiredAction;
          } else {
            const gap = permissionGap(integration, gateAccess);
            if (gap) {
              availability = "PERMISSION_MISSING";
              reason = gap;
              requiredAction = `Grant the required ${gateAccess} permission for ${integration?.name ?? meta.integration}.`;
            }
          }
        }
      }

      // S8.7 — a runtime that has seen this tool's provider fail since it was
      // registered: unavailable, in the runtime's fixed words. Worse only.
      const unavailable = isUsable(availability) ? this.deps.runtimeUnavailable?.(tool.id) : null;
      if (unavailable) {
        availability = "NOT_CONNECTED";
        reason = unavailable.reason;
        requiredAction = unavailable.requiredAction;
      }

      // A label that promises "needs approval" is wrong once the real blocker
      // is a permission that was never granted: approval cannot fix that.
      const label = availability === "PERMISSION_MISSING" ? withoutApprovalSuffix(meta.label) : meta.label;

      // The marketing report is an internal operation whose CONTENT depends on
      // which advertising sources are connected. Said from live state, never
      // from the tool's static text.
      const description =
        tool.id === "marketing.report.generate"
          ? reportSourcesSentence(byId, registeredToolIds, stateUnavailable)
          : meta.description;

      capabilities.push({
        id: tool.id,
        label,
        description,
        group: meta.group,
        integration: isManagement ? null : meta.integration,
        registered: true,
        availability,
        access,
        ...(internalWrite ? { internalWrite: true as const } : {}),
        ...(meta.googleService && !isManagement ? { service: meta.googleService } : {}),
        reason,
        requiredAction,
      });
    }

    // --- planned capability -------------------------------------------------
    // Declared, connectable, but with no client in this build. Reported so a
    // roadmap item is never mistaken for a working feature.
    for (const planned of plannedCapabilities()) {
      const integration = byId.get(planned.integration);
      capabilities.push({
        id: planned.id,
        label: planned.label,
        description: planned.description,
        group: planned.group,
        integration: planned.integration,
        registered: false,
        availability: "PLANNED",
        access: planned.access,
        reason: `This build has no client for ${planned.label.replace(" (planned)", "")}, so no action can run even once ${integration?.name ?? "the provider"} is connected.`,
        requiredAction: null,
      });
    }

    // --- implemented, but not registered in THIS process ---------------------
    //
    // A Google service can be fully built and still have no tools registered
    // here, because registration needs a Google OAuth client on the server.
    // Reporting nothing at all would be a worse lie than the one this service
    // was written to fix: the capability genuinely exists in the build, and
    // what is missing is configuration the operator can supply.
    //
    // So each implemented service with no registered tool is reported with the
    // reason and the remedy — the "available after connection" bucket.
    // Only genuinely REGISTERED ids count here. Using every id would let the
    // planned entries — `google.docs`, `google.sheets` — satisfy the `google.`
    // prefix check and silently mask Google Ads, which is implemented and
    // equally unregistered on a server with no OAuth client.
    const registeredIds = capabilities.filter((c) => c.registered).map((c) => c.id);
    for (const service of GOOGLE_SERVICES) {
      if (!service.implemented) continue;
      // `ads` tools are `google.*`; the Workspace ones are `gmail.*` etc.
      const prefix = service.id === "ads" ? "google." : `${service.id}.`;
      if (registeredIds.some((id) => id.startsWith(prefix))) continue;

      const google = byId.get("google");
      const configured = google !== undefined && google.health !== "DISABLED";

      capabilities.push({
        id: `${service.id}.unavailable`,
        label: `${service.label} read actions`,
        description: service.description,
        group: "google",
        integration: "google",
        // Honest: no tool is registered, so nothing can run.
        registered: false,
        availability: configured ? "NOT_CONNECTED" : "NOT_CONFIGURED",
        access: "read",
        reason: configured
          ? `${service.label} reads are built, but no Google account is connected yet.`
          : `${service.label} reads are built, but this server has no Google OAuth client configured, so no account can be connected.`,
        requiredAction: configured
          ? `Connect your Google account and include ${service.label}.`
          : "Set GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET and GOOGLE_REDIRECT_URI on the server, then restart.",
      });
    }

    capabilities.sort(byUsefulness);

    return {
      summary: summarise(capabilities),
      capabilities,
      integrations: this.groupByIntegration(capabilities, integrations),
      general: capabilities.filter((c) => c.integration === null),
      ...(stateUnavailable ? { stateUnavailable: true } : {}),
    };
  }

  /** Capabilities for ONE integration, answering "Gmail ke saath kya kar sakte ho?". */
  async forIntegration(
    userId: string,
    integrationId: string
  ): Promise<IntegrationCapabilityView | null> {
    const report = await this.report(userId);
    return report.integrations.find((i) => i.integration === integrationId) ?? null;
  }

  /** Only integrations whose REAL connection state is connected. */
  async connectedIntegrations(userId: string): Promise<IntegrationCapabilityView[]> {
    const report = await this.report(userId);
    // `connection === "CONNECTED"` is a fact about stored configuration that the
    // integration service derives; `health` is whether a real call has ever
    // succeeded. Both are reported, and neither is inferred from the other.
    return report.integrations.filter((i) => i.connection === "CONNECTED");
  }

  /**
   * Permissions across every integration, with registered and granted kept apart.
   */
  async permissions(userId: string): Promise<PermissionReport> {
    const integrations = (await this.deps.integrations.listIntegrations(userId)) ?? [];
    const permissions: PermissionView[] = [];

    for (const integration of integrations) {
      const disconnected = integration.connection !== "CONNECTED";

      for (const permission of integration.permissions) {
        // A disconnected provider has granted NOTHING, whatever a stale
        // permission list might imply. This is the specific misreport that made
        // a disconnected Google look as though it had granted Gmail access.
        const granted = disconnected ? false : permission.granted;

        permissions.push({
          id: permission.id,
          label: permission.label,
          integration: integration.id,
          // This build knows how to request it — true regardless of connection.
          registered: true,
          granted,
          access: permission.access,
          // Approval applies only to a write that is actually granted. A write
          // permission the provider never gave is a MISSING permission, and
          // saying it "requires confirmation" suggests an approval could fix it.
          requiresConfirmation: granted && permission.access === "write",
          reason: granted
            ? null
            : disconnected
              ? `${integration.name} is ${integration.connection.toLowerCase().replace(/_/g, " ")}. ${
                  integration.configKind === "oauth"
                    ? "An OAuth connection is required before any permission can be granted."
                    : "Configure and connect it first."
                }`
              : `${integration.name} is connected but has not granted this permission.`,
        });
      }
    }

    const granted = permissions.filter((p) => p.granted);
    return {
      permissions,
      grantedCount: granted.length,
      missingCount: permissions.length - granted.length,
      writeCount: granted.filter((p) => p.access === "write").length,
    };
  }

  // -------------------------------------------------------------------------

  private groupByIntegration(
    capabilities: CapabilityView[],
    integrations: IntegrationView[]
  ): IntegrationCapabilityView[] {
    return INTEGRATION_CATALOG.map((descriptor) => {
      const state = integrations.find((i) => i.id === descriptor.id);
      const own = capabilities.filter((c) => c.integration === descriptor.id);

      const executable = own.filter((c) => isUsable(c.availability));
      const unavailable = own.filter((c) => !isUsable(c.availability));

      // One sentence for the whole integration, taken from its capabilities
      // rather than invented: whatever is blocking them is what is blocking it.
      const blocked = unavailable.find((c) => c.reason !== null);

      return {
        integration: descriptor.id,
        name: descriptor.name,
        group: groupForToolId(`${descriptor.id}.`).group as CapabilityGroup,
        connection: state?.connection ?? "NOT_CONNECTED",
        health: state?.health ?? "NOT_CONNECTED",
        // MASKED at construction. An email is masked as an email; anything else
        // as an identifier. Neither reproduces the full value.
        account: state?.account
          ? state.account.label.includes("@")
            ? maskEmail(state.account.label)
            : maskIdentifier(state.account.label)
          : null,
        enabledServices: state?.enabledServices ?? [],
        executable,
        unavailable,
        blockedReason: executable.length > 0 ? null : (blocked?.reason ?? null),
        requiredAction: executable.length > 0 ? null : (blocked?.requiredAction ?? null),
      };
    });
  }
}

// ---------------------------------------------------------------------------

// One ordering, shared with the presentation layer (`@jarvis/core`).
const AVAILABILITY_ORDER = CAPABILITY_AVAILABILITY_ORDER;

/** Most usable first, then alphabetical, so the order is stable across calls. */
function byUsefulness(a: CapabilityView, b: CapabilityView): number {
  const rank =
    AVAILABILITY_ORDER.indexOf(a.availability) - AVAILABILITY_ORDER.indexOf(b.availability);
  return rank !== 0 ? rank : a.label.localeCompare(b.label);
}

function summarise(capabilities: CapabilityView[]): CapabilitySummary {
  return {
    total: capabilities.length,
    executable: capabilities.filter((c) => c.availability === "EXECUTABLE").length,
    requiresConfirmation: capabilities.filter((c) => c.availability === "REQUIRES_CONFIRMATION")
      .length,
    unavailable: capabilities.filter(
      (c) => !isUsable(c.availability) && c.availability !== "PLANNED"
    ).length,
    planned: capabilities.filter((c) => c.availability === "PLANNED").length,
  };
}
