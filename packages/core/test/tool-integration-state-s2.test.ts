// Integration Reliability Stage 2 — the tool-to-integration-state table and the
// strict state parser. Pure: no database, no registry.

import { describe, it, expect } from "vitest";
import {
  AUTOMATION_LIBRARY_TOOL_IDS,
  AUTOMATION_PLANNING_TOOL_IDS,
  INTEGRATION_CATALOG,
  INTEGRATION_IDS,
  INTEGRATION_STATE_GATED_TOOLS,
  INTEGRATION_STATE_MANAGEMENT_EXEMPT_TOOLS,
  INTEGRATION_STATE_NOT_BACKED_TOOLS,
  SHARED_CONNECTION_TOOLS,
  classifyToolForIntegrationState,
  integrationDisabledReason,
  integrationStateTargetOf,
  integrationStateUnavailableReason,
  isMcpToolId,
  parseIntegrationStateStrict,
  recogniseIntegrationStateRefusal,
} from "../src/index.js";

describe("the three categories are disjoint", () => {
  it("no tool id is in two of them", () => {
    const gated = Object.keys(INTEGRATION_STATE_GATED_TOOLS);
    const exempt = Object.keys(INTEGRATION_STATE_MANAGEMENT_EXEMPT_TOOLS);
    const notBacked = Object.keys(INTEGRATION_STATE_NOT_BACKED_TOOLS);
    expect(gated.filter((id) => exempt.includes(id))).toEqual([]);
    expect(gated.filter((id) => notBacked.includes(id))).toEqual([]);
    expect(exempt.filter((id) => notBacked.includes(id))).toEqual([]);
  });

  it("classifies each exact id into the category it is listed in", () => {
    for (const id of Object.keys(INTEGRATION_STATE_GATED_TOOLS)) expect(classifyToolForIntegrationState(id).kind).toBe("gated");
    for (const id of Object.keys(INTEGRATION_STATE_MANAGEMENT_EXEMPT_TOOLS)) expect(classifyToolForIntegrationState(id).kind).toBe("management_exempt");
    for (const id of Object.keys(INTEGRATION_STATE_NOT_BACKED_TOOLS)) expect(classifyToolForIntegrationState(id).kind).toBe("not_integration_backed");
  });

  it("gates only real integration ids", () => {
    for (const integration of Object.values(INTEGRATION_STATE_GATED_TOOLS)) {
      expect((INTEGRATION_IDS as readonly string[]).includes(integration)).toBe(true);
    }
  });
});

describe("integration-management tools stay reachable while an integration is off", () => {
  it("exempts every integration.* tool, so enable and disable are never gated", () => {
    for (const id of [
      "integration.list", "integration.status", "integration.health", "integration.permissions", "integration.audit",
      "integration.test", "integration.validate", "integration.connect", "integration.configure",
      "integration.reconnect", "integration.enable", "integration.disable", "integration.disconnect",
    ]) {
      expect(classifyToolForIntegrationState(id).kind, id).toBe("management_exempt");
      expect(integrationStateTargetOf(id)).toBeNull();
    }
  });

  it("exempts the capability reports and self.describe", () => {
    for (const id of ["capabilities.list", "capabilities.connected", "capabilities.integration", "capabilities.permissions", "self.describe"]) {
      expect(classifyToolForIntegrationState(id).kind, id).toBe("management_exempt");
    }
  });
});

describe("the mapping to integrations", () => {
  it("gates every shared-connection tool that names a switchable integration, on that integration", () => {
    for (const [toolId, entry] of Object.entries(SHARED_CONNECTION_TOOLS)) {
      if (entry.integration === "browser") {
        // The browser service has no per-user switch.
        expect(classifyToolForIntegrationState(toolId).kind, toolId).toBe("not_integration_backed");
        continue;
      }
      expect(integrationStateTargetOf(toolId), toolId).toBe(entry.integration);
    }
  });

  it("gates every catalogue action's tool on its own integration", () => {
    for (const descriptor of INTEGRATION_CATALOG) {
      for (const action of descriptor.actions) {
        if (!action.toolId) continue;
        expect(integrationStateTargetOf(action.toolId), `${descriptor.id}:${action.toolId}`).toBe(descriptor.id);
      }
    }
  });

  it("puts Google Ads reads, Workspace reads and write planners on the one google switch", () => {
    for (const id of ["google.accounts", "google.campaigns", "google.insights", "gmail.search", "drive.searchFiles", "calendar.getEvent", "google.plan.gmail.sendDraft", "google.plan.calendar.deleteEvent"]) {
      expect(integrationStateTargetOf(id), id).toBe("google");
    }
  });

  it("gates a marketing publish on Meta and leaves the rest of marketing alone", () => {
    for (const id of ["marketing.content.publish", "marketing.publish.prepare", "marketing.publish.resolve"]) {
      expect(integrationStateTargetOf(id), id).toBe("meta");
    }
    for (const id of ["marketing.campaign.create", "marketing.content.plan", "marketing.report.generate", "marketing.recommendations"]) {
      expect(classifyToolForIntegrationState(id).kind, id).toBe("not_integration_backed");
    }
  });

  it("never classifies an unknown marketing publish tool as 'not backed' — it must be unclassified", () => {
    expect(classifyToolForIntegrationState("marketing.publish.somethingNew").kind).toBe("unclassified");
    expect(classifyToolForIntegrationState("marketing.content.publishLater").kind).toBe("unclassified");
  });

  it("maps the maps.* tools, including the one that reverse-geocodes, on google-maps", () => {
    for (const id of ["maps.search", "maps.nearby", "maps.geocode", "maps.reverse.geocode", "maps.current.location", "maps.route", "maps.distance", "maps.place"]) {
      expect(integrationStateTargetOf(id), id).toBe("google-maps");
    }
  });
});

describe("MCP is one explicit family", () => {
  it("recognises mcp.<server>.<tool> and maps it to the mcp integration", () => {
    expect(isMcpToolId("mcp.docs.search_notes")).toBe(true);
    expect(integrationStateTargetOf("mcp.units.convert_length")).toBe("mcp");
  });

  it("does not take a lookalike for a family member", () => {
    for (const id of ["mcp", "mcp.", "mcp.docs", "mcp..x", "mcpx.a.b", "xmcp.a.b", ""]) {
      expect(isMcpToolId(id), id).toBe(false);
      expect(integrationStateTargetOf(id), id).toBeNull();
    }
  });
});

describe("n8n: only actual contact with the instance is gated", () => {
  it("blocks exactly the trigger, the sync, the allow-list apply, discovery and the two assignments that read n8n", () => {
    const blocked = Object.entries(INTEGRATION_STATE_GATED_TOOLS)
      .filter(([, integration]) => integration === "n8n")
      .map(([id]) => id)
      .sort();
    expect(blocked).toEqual([
      "automation.library.allowlist.add",
      "automation.library.sync",
      "n8n.access.add",
      "n8n.access.review",
      "n8n.trigger",
      "n8n.workflows.list",
    ]);
  });

  it("leaves local search, status, inspection, proposal, matching and drafts available", () => {
    const local = [
      AUTOMATION_LIBRARY_TOOL_IDS.search,
      AUTOMATION_LIBRARY_TOOL_IDS.status,
      AUTOMATION_LIBRARY_TOOL_IDS.inspect,
      AUTOMATION_LIBRARY_TOOL_IDS.propose,
      AUTOMATION_PLANNING_TOOL_IDS.match,
      AUTOMATION_PLANNING_TOOL_IDS.draftCreate,
      AUTOMATION_PLANNING_TOOL_IDS.draftRevise,
      AUTOMATION_PLANNING_TOOL_IDS.draftGet,
      AUTOMATION_PLANNING_TOOL_IDS.draftList,
    ];
    for (const id of local) {
      expect(classifyToolForIntegrationState(id).kind, id).toBe("not_integration_backed");
      expect(integrationStateTargetOf(id), id).toBeNull();
    }
  });

  it("does not guess from the automation. prefix: an unknown automation tool is unclassified", () => {
    expect(classifyToolForIntegrationState("automation.library.somethingNew").kind).toBe("unclassified");
  });
});

describe("parseIntegrationStateStrict", () => {
  it.each<[string, string | null | undefined, string]>([
    ["null", null, "absent"],
    ["undefined", undefined, "absent"],
    ["the empty string", "", "absent"],
    ["enabled true", JSON.stringify({ enabled: true, enabledServices: [], lastSuccessfulSyncAt: null }), "enabled"],
    ["enabled false", JSON.stringify({ enabled: false, enabledServices: ["gmail"], lastSuccessfulSyncAt: null }), "disabled"],
    ["enabled true, nothing else", '{"enabled":true}', "enabled"],
    ["malformed JSON", "{not json", "corrupt"],
    ["truncated JSON", '{"enabled":fal', "corrupt"],
    ["whitespace only", "   ", "corrupt"],
    ["a JSON array", "[true]", "corrupt"],
    ["a JSON string", '"enabled"', "corrupt"],
    ["a JSON number", "1", "corrupt"],
    ["JSON true", "true", "corrupt"],
    ["JSON null", "null", "corrupt"],
    ["an object without enabled", '{"enabledServices":[]}', "corrupt"],
    ["enabled as a string", '{"enabled":"false"}', "corrupt"],
    ["enabled as a number", '{"enabled":0}', "corrupt"],
    ["enabled as null", '{"enabled":null}', "corrupt"],
  ])("%s -> %s", (_label, raw, expected) => {
    expect(parseIntegrationStateStrict(raw).status).toBe(expected);
  });

  it("never reads a corrupt value as enabled", () => {
    for (const raw of ["{", "[]", "0", '{"enabled":"true"}', "{}"]) {
      expect(parseIntegrationStateStrict(raw).status).not.toBe("enabled");
      expect(parseIntegrationStateStrict(raw).status).not.toBe("absent");
    }
  });

  it("rejects a non-string value rather than coercing it", () => {
    expect(parseIntegrationStateStrict({ enabled: true } as unknown as string).status).toBe("corrupt");
  });
});

describe("the refusal sentences", () => {
  it("are fixed, name the integration and carry no id, user or detail", () => {
    for (const id of INTEGRATION_IDS) {
      const off = integrationDisabledReason(id);
      const unavailable = integrationStateUnavailableReason(id);
      expect(off).toMatch(/switched off/);
      expect(unavailable).toMatch(/could not be verified/);
      expect(off).not.toMatch(/\{|\}|undefined|\d{4,}/);
      expect(unavailable).not.toMatch(/\{|\}|undefined|\d{4,}/);
    }
  });

  it("are recognised exactly, and nothing else is", () => {
    for (const id of INTEGRATION_IDS) {
      expect(recogniseIntegrationStateRefusal(integrationDisabledReason(id))).toEqual({ kind: "disabled", integration: id });
      expect(recogniseIntegrationStateRefusal(integrationStateUnavailableReason(id))).toEqual({ kind: "unavailable", integration: id });
    }
    expect(recogniseIntegrationStateRefusal("Not authorized to access this ad account")).toBeNull();
    expect(recogniseIntegrationStateRefusal(`${integrationDisabledReason("meta")} extra`)).toBeNull();
    expect(recogniseIntegrationStateRefusal(undefined)).toBeNull();
  });
});
