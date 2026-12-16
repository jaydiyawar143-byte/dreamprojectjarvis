import { describe, expect, it } from "vitest";
import { n8nWorkflowPermissions, N8N_GRANTABLE_BY_ROLE } from "../src/shared-connection-authz.js";

const both = ["workflow_read", "workflow_execute"];

describe("n8n workflow permissions by membership role and grant", () => {
  it("gives owners and admins both, with or without a grant", () => {
    for (const role of ["owner", "admin"]) {
      expect(n8nWorkflowPermissions(role, [])).toEqual({ read: true, execute: true });
    }
  });

  it("gives a member nothing merely for belonging", () => {
    expect(n8nWorkflowPermissions("member", [])).toEqual({ read: false, execute: false });
    expect(n8nWorkflowPermissions("viewer", [])).toEqual({ read: false, execute: false });
  });

  it("keeps read and execute apart, and execute needs read", () => {
    expect(n8nWorkflowPermissions("member", ["workflow_read"])).toEqual({ read: true, execute: false });
    expect(n8nWorkflowPermissions("member", ["workflow_execute"])).toEqual({ read: false, execute: false });
    expect(n8nWorkflowPermissions("member", both)).toEqual({ read: true, execute: true });
  });

  it("never lets a viewer execute, whatever is stored", () => {
    expect(n8nWorkflowPermissions("viewer", both)).toEqual({ read: true, execute: false });
    expect(N8N_GRANTABLE_BY_ROLE.viewer).toEqual(["workflow_read"]);
  });

  it("gives an unknown role nothing", () => {
    for (const role of ["", "Owner", "__proto__", "superadmin"]) {
      expect(n8nWorkflowPermissions(role, both)).toEqual({ read: false, execute: false });
    }
  });
});
