import { describe, expect, it } from "vitest";
import { isN8nPermission, isWorkflowBoundTo, n8nEntryIdOfRef, workflowReview } from "../src/n8n-workflow-identity.js";

const scope = { tenantId: "org-a", instanceKey: "inst-1" };
const row = {
  tenantId: "org-a",
  instanceKey: "inst-1",
  libraryVersionId: "v1",
  metadataVersionId: "v1" as string | null,
  observedVersionId: null as string | null,
  description: null as string | null,
  inputContract: null as unknown,
};

describe("connection identity of a registered workflow", () => {
  it("accepts only the same organization AND the same instance", () => {
    expect(isWorkflowBoundTo(row, scope)).toBe(true);
    expect(isWorkflowBoundTo(row, { ...scope, instanceKey: "inst-2" })).toBe(false);
    expect(isWorkflowBoundTo(row, { ...scope, tenantId: "org-b" })).toBe(false);
  });

  it("reads a legacy row, or no current connection, as bound to nothing", () => {
    expect(isWorkflowBoundTo({ ...row, tenantId: null }, scope)).toBe(false);
    expect(isWorkflowBoundTo({ ...row, instanceKey: undefined }, scope)).toBe(false);
    expect(isWorkflowBoundTo(row, null)).toBe(false);
  });

  it("takes n8n's workflow id only from a reference of this instance", () => {
    expect(n8nEntryIdOfRef("inst-1:abc", "inst-1")).toBe("abc");
    expect(n8nEntryIdOfRef("inst-2:abc", "inst-1")).toBeNull();
    expect(n8nEntryIdOfRef(null, "inst-1")).toBeNull();
    expect(n8nEntryIdOfRef("inst-1:", "inst-1")).toBeNull();
  });

  it("knows the two permission names and no other", () => {
    expect(isN8nPermission("workflow_read")).toBe(true);
    expect(isN8nPermission("workflow_execute")).toBe(true);
    expect(isN8nPermission("workflow_delete")).toBe(false);
    expect(isN8nPermission(1)).toBe(false);
  });
});

describe("workflow version review", () => {
  const contract = { source: "declared", fields: [] };

  it("flags nothing when the approved version is the one on record", () => {
    expect(workflowReview({ ...row, inputContract: contract })).toEqual({ workflowChanged: false, metadataOutdated: false, contractOutdated: false });
  });

  it("flags a workflow seen at another version than the approved one", () => {
    expect(workflowReview({ ...row, observedVersionId: "v2" }).workflowChanged).toBe(true);
    expect(workflowReview(row, "v2").workflowChanged).toBe(true);
    expect(workflowReview(row, "v1").workflowChanged).toBe(false);
    // Nothing known from the catalog is not evidence of a change.
    expect(workflowReview(row, null).workflowChanged).toBe(false);
  });

  it("cannot establish anything without an approved version", () => {
    expect(workflowReview({ ...row, libraryVersionId: null }).workflowChanged).toBe(true);
  });

  it("flags metadata written against another version, or against none", () => {
    for (const metadataVersionId of ["v0", null]) {
      expect(workflowReview({ ...row, metadataVersionId, inputContract: contract })).toMatchObject({ metadataOutdated: true, contractOutdated: true });
      expect(workflowReview({ ...row, metadataVersionId, description: "x" })).toMatchObject({ metadataOutdated: true, contractOutdated: false });
    }
  });

  it("has nothing to review when nobody wrote metadata", () => {
    expect(workflowReview({ ...row, metadataVersionId: null }).metadataOutdated).toBe(false);
  });
});
