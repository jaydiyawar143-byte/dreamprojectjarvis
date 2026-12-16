// ---------------------------------------------------------------------------
// n8n Phase B.2 — which connection a registered workflow belongs to, whether
// what was written about it still describes it, and the two permissions an
// Organization may grant. Pure: no I/O.
//
// IDENTITY. A connection is the Organization that owns it AND the instance
// (`libraryInstanceKey`, a hash of the base URL — never the URL). A row records
// both when an approved proposal adds it. A row recording neither is bound to
// nothing: it is never guessed to belong to the current connection.
//
// VERSION. The only marker is n8n's own `versionId`: the one the allow-list
// proposal was approved for. n8n changes it when a workflow is saved, so a
// cosmetic edit can count as a change — the cautious side. No fingerprint is
// computed from workflow content, so no node parameter or credential can reach
// one. "No change seen" is never reported as "unchanged".
// ---------------------------------------------------------------------------

export const N8N_PERMISSIONS = ["workflow_read", "workflow_execute"] as const;
export type N8nPermission = (typeof N8N_PERMISSIONS)[number];

export function isN8nPermission(value: unknown): value is N8nPermission {
  return typeof value === "string" && (N8N_PERMISSIONS as readonly string[]).includes(value);
}

/** One Organization's use of one n8n instance. */
export interface N8nConnectionScope {
  tenantId: string;
  instanceKey: string;
}

export function isWorkflowBoundTo(
  row: { tenantId?: string | null; instanceKey?: string | null },
  scope: N8nConnectionScope | null | undefined
): boolean {
  return !!scope && !!row.tenantId && !!row.instanceKey && row.tenantId === scope.tenantId && row.instanceKey === scope.instanceKey;
}

/** n8n's workflow id from a row's library reference, only when the reference names this instance. */
export function n8nEntryIdOfRef(libraryEntryRef: string | null | undefined, instanceKey: string): string | null {
  const prefix = `${instanceKey}:`;
  if (!libraryEntryRef || !libraryEntryRef.startsWith(prefix)) return null;
  return libraryEntryRef.slice(prefix.length) || null;
}

export interface N8nWorkflowReview {
  /** The workflow was seen at another version than the approved one, or no version was approved. */
  workflowChanged: boolean;
  /** Something was written about the workflow against another version. */
  metadataOutdated: boolean;
  /** ...and that something includes a declared input contract. */
  contractOutdated: boolean;
}

export function workflowReview(
  row: {
    libraryVersionId?: string | null;
    metadataVersionId?: string | null;
    observedVersionId?: string | null;
    description?: string | null;
    inputContract?: unknown;
  },
  /** The version the Automation Library's last sync saw, when known. */
  catalogVersionId?: string | null
): N8nWorkflowReview {
  const approved = row.libraryVersionId ?? null;
  const differs = (seen: string | null | undefined) => !!seen && seen !== approved;
  const outdated = approved === null || row.metadataVersionId !== approved;
  const hasContract = row.inputContract !== null && row.inputContract !== undefined;
  return {
    workflowChanged: approved === null || differs(row.observedVersionId) || differs(catalogVersionId),
    metadataOutdated: (hasContract || !!row.description) && outdated,
    contractOutdated: hasContract && outdated,
  };
}
