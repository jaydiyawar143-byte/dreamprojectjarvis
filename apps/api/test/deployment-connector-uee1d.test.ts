// ---------------------------------------------------------------------------
// UEE Phase 1D — the `deployment` connector in the operator command.
//
// The one place that records who owns it is the tenant-admin command. These
// prove the command accepts exactly `deployment/capabilities` (and nothing near
// it), that the same key is the one authorization reads, and that no default
// owner exists anywhere in the runtime.
// ---------------------------------------------------------------------------

import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, it, expect } from "vitest";
import { SHARED_CONNECTOR_KEYS, SHARED_INTEGRATION_CONNECTORS, sharedConnectorFor } from "@jarvis/core";
import { validateTenantAdminCommand } from "@jarvis/db";
import { parseTenantAdminArgs } from "../scripts/tenant-admin/tenant-admin-cli.js";

const COMMON = ["--confirm-target=db.internal:5432/jarvis_prod", "--as=operator-1"];

describe("the deployment connector and the operator command", () => {
  it("parses an assignment of deployment/capabilities", () => {
    const parsed = parseTenantAdminArgs(["assign-connector", "--provider=deployment", "--connector=capabilities", "--tenant=org-1", ...COMMON]);
    expect(parsed).toMatchObject({
      ok: true,
      args: { command: { verb: "assign-connector", providerId: "deployment", connector: "capabilities", tenantId: "org-1" }, execute: false },
    });
  });

  it("refuses a near miss", () => {
    for (const [provider, connector] of [["deployment", "service"], ["deployment", "rest"], ["capabilities", "deployment"], ["deployments", "capabilities"]]) {
      const parsed = parseTenantAdminArgs(["assign-connector", `--provider=${provider}`, `--connector=${connector}`, "--tenant=org-1", ...COMMON]);
      expect(parsed.ok, `${provider}/${connector}`).toBe(false);
    }
  });

  it("is accepted by the writer's own validation, which does not trust the CLI", () => {
    expect(validateTenantAdminCommand({ verb: "assign-connector", providerId: "deployment", connector: "capabilities", tenantId: "org-1" })).toEqual({ ok: true });
    expect(validateTenantAdminCommand({ verb: "assign-connector", providerId: "deployment", connector: "other", tenantId: "org-1" })).toMatchObject({ ok: false, code: "UNKNOWN_CONNECTOR" });
  });

  it("is the key authorization reads, listed once, and is not a per-user integration", () => {
    expect(SHARED_INTEGRATION_CONNECTORS.deployment).toEqual({ providerId: "deployment", connector: "capabilities" });
    expect(SHARED_CONNECTOR_KEYS.filter((k) => k.providerId === "deployment")).toHaveLength(1);
    // The integration views ask this by integration id; `deployment` is not an integration, so it never reaches them.
    expect(sharedConnectorFor("deployment")).toEqual(SHARED_INTEGRATION_CONNECTORS.deployment);
  });

  it("is assigned nowhere in the runtime: no source file other than the operator command records an owner for it", () => {
    const hits: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const p = join(dir, name);
        if (statSync(p).isDirectory()) { if (name !== "node_modules" && name !== "dist") walk(p); continue; }
        if (!p.endsWith(".ts")) continue;
        if (/assignConnector|connectorOwner\.(create|upsert|update)/.test(readFileSync(p, "utf8"))) hits.push(p.split("\\").join("/"));
      }
    };
    walk(join(__dirname, "..", "src"));
    expect(hits).toEqual([]);
  });
});
