// ---------------------------------------------------------------------------
// Phase 2A — ONE reading of an integration's state, for every screen.
//
// There were three: the Integration Center read `connection` + `health` off the
// IntegrationView, Settings → Connections computed its own `CredentialStatus`
// in the legacy credentials router (from environment-variable presence, and a
// fixed NOT_CONNECTED for Google), and the Google test read only the stored
// row. They disagreed about the same account.
//
// This is NOT a fourth status system. It adds no state of its own: it reads the
// two facts an IntegrationView already carries (`connection`: is it set up,
// `health`: does it work) and the one the check now records (`verification`:
// what the last check actually reached), and names the combination. The
// separation AGENTS.md demands is kept — set up is never collapsed into works.
//
// THE HONESTY RULE. "Connected and provider-verified" requires a check whose
// basis is the provider. A check that read only the stored connection, however
// green, is "connected, not verified". A check that expired, or never ran, is
// "not recently verified". Nothing here can turn the second or third into the
// first.
// ---------------------------------------------------------------------------

import type { IntegrationView } from "./types/integration.js";

export const INTEGRATION_STATUS_KINDS = [
  "connected_verified",
  "connected_not_verified",
  "not_connected",
  "permission_missing",
  "reauthorization_required",
  "not_configured",
  "verification_unavailable",
  "verification_failed",
] as const;

export type IntegrationStatusKind = (typeof INTEGRATION_STATUS_KINDS)[number];

export interface IntegrationStatus {
  kind: IntegrationStatusKind;
  /** Plain words for a person. */
  label: string;
  /** True only for a provider-backed success. The one place "verified" is decided. */
  verified: boolean;
}

const LABELS: Record<IntegrationStatusKind, string> = {
  connected_verified: "Connected — verified",
  connected_not_verified: "Connected — not recently verified",
  not_connected: "Not connected",
  permission_missing: "Permission missing",
  reauthorization_required: "Reauthorization required",
  not_configured: "Not configured",
  verification_unavailable: "Verification unavailable",
  verification_failed: "Verification failed",
};

type StatusInput = Pick<IntegrationView, "connection" | "health" | "configKind"> & {
  verification?: IntegrationView["verification"];
};

function status(kind: IntegrationStatusKind, label?: string): IntegrationStatus {
  return { kind, label: label ?? LABELS[kind], verified: kind === "connected_verified" };
}

/**
 * The state a person sees for one integration. Order matters: what the person
 * can act on first (switched off, reauthorize, permission), then whether it is
 * set up, then how far it has been verified.
 */
export function classifyIntegrationStatus(view: StatusInput): IntegrationStatus {
  const outcome = view.verification?.outcome;

  if (view.connection === "DISABLED" || view.health === "DISABLED") {
    return status("not_connected", "Switched off");
  }
  if (view.connection === "NEEDS_REAUTH" || view.health === "NEEDS_REAUTH" || outcome === "reauthorization_required") {
    return status("reauthorization_required");
  }
  if (outcome === "permission_missing") return status("permission_missing");

  if (view.connection === "NOT_CONNECTED") {
    // A server-managed integration has no "connect": it is set up by the
    // administrator or it is not.
    return status(view.configKind === "server-managed" || view.health === "CONFIG_REQUIRED" ? "not_configured" : "not_connected");
  }
  // Something is on record but unusable (a stored credential that will not
  // decrypt, or a check the provider refused): a failure to act on, not a
  // missing setup. Decided before "partly configured" so it is never hidden by it.
  if (outcome === "failed") return status("verification_failed");
  if (view.connection === "PARTIAL" || view.health === "CONFIG_REQUIRED" || outcome === "not_configured") {
    return status("not_configured");
  }

  // Set up from here on.
  if (outcome === "verification_unavailable") return status("verification_unavailable");
  if (view.health === "ERROR") return status("verification_failed");

  if (view.health === "CONNECTED" && view.verification?.basis === "provider" && outcome === "verified") {
    return status("connected_verified");
  }
  // Healthy on paper, but nothing provider-backed stands behind it: say so.
  return status("connected_not_verified");
}

/**
 * The legacy Settings vocabulary (`CredentialStatus`), derived from the same
 * classification so the two screens cannot disagree. The five original values
 * keep their meaning; the three new ones are additions for states the old
 * vocabulary had to hide.
 */
export type LegacyCredentialStatus =
  | "CONNECTED"
  | "CONFIGURED"
  | "NOT_CONNECTED"
  | "CONFIGURATION_REQUIRED"
  | "INVALID"
  | "PERMISSION_MISSING"
  | "NEEDS_REAUTH"
  | "VERIFICATION_UNAVAILABLE";

const LEGACY: Record<IntegrationStatusKind, LegacyCredentialStatus> = {
  connected_verified: "CONNECTED",
  connected_not_verified: "CONFIGURED",
  not_connected: "NOT_CONNECTED",
  permission_missing: "PERMISSION_MISSING",
  reauthorization_required: "NEEDS_REAUTH",
  not_configured: "CONFIGURATION_REQUIRED",
  verification_unavailable: "VERIFICATION_UNAVAILABLE",
  verification_failed: "INVALID",
};

export function legacyCredentialStatus(view: StatusInput): LegacyCredentialStatus {
  return LEGACY[classifyIntegrationStatus(view).kind];
}
