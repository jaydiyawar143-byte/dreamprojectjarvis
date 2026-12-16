// ---------------------------------------------------------------------------
// Integration Reliability Stage 2 — no tool is left unclassified, and the
// production composition root wires the gate everywhere it must.
//
// A tool that is in no category is allowed by the gate (it cannot refuse what it
// does not know). THIS file is what keeps that from being a hole: it gathers the
// ids from every source that can name a tool and fails for any the table does
// not classify, so a new integration-backed tool cannot ship ungated by accident.
//
// Sources, deliberately overlapping:
//   - the REAL container's tool registry (built, nothing connected)
//   - every agent policy's allowlist (what a model may propose)
//   - every exported tool-id constant
//   - the shared-connection table and the integration catalogue's actions
//   - a scan of `super("<id>", ...)` in the tool sources
// ---------------------------------------------------------------------------

import { readdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ALL_BROWSER_TOOL_IDS,
  ALL_MARKETING_TOOL_IDS,
  AUTOMATION_LIBRARY_TOOL_IDS,
  AUTOMATION_PLANNING_TOOL_IDS,
  DESKTOP_CHAT_TOOL_IDS,
  INTEGRATION_CATALOG,
  INTEGRATION_STATE_GATED_TOOLS,
  INTEGRATION_STATE_MANAGEMENT_EXEMPT_TOOLS,
  INTEGRATION_STATE_NOT_BACKED_TOOLS,
  MARKETING_PUBLISH_TOOL_IDS,
  MEMORY_TOOL_IDS,
  SHARED_CONNECTION_TOOLS,
  classifyToolForIntegrationState,
  integrationStateTargetOf,
} from "@jarvis/core";
import { AGENT_POLICIES } from "@jarvis/agents";
import {
  CAPABILITY_TOOL_IDS,
  GOOGLE_WORKSPACE_TOOL_IDS,
  GOOGLE_WRITE_TOOL_IDS,
  INTEGRATION_TOOL_IDS,
  MAPS_TOOL_IDS,
  SELF_TOOL_IDS,
  TASK_TOOL_IDS,
} from "@jarvis/tools";

import { getContainer, resetContainer } from "../src/services/container.js";
import { readRepoFile, stripComments } from "./helpers/source-scan.js";

const REPO = new URL("../../../", import.meta.url);

/** `super("meta.accounts", ...)` and `super(\n  "gmail.search", ...)` in the tool sources. */
function idsScannedFromToolSources(): string[] {
  const dir = new URL("packages/tools/src/tools/", REPO);
  const found = new Set<string>();
  for (const file of readdirSync(dir)) {
    if (!file.endsWith(".ts")) continue;
    const code = stripComments(readRepoFile(join("packages/tools/src/tools", file)));
    for (const match of code.matchAll(/super\(\s*["']([a-z][A-Za-z0-9_]*(?:\.[A-Za-z0-9_]+)+)["']/g)) found.add(match[1]!);
  }
  return [...found];
}

function containerRegistryIds(): string[] {
  vi.stubEnv("NODE_ENV", "development");
  vi.stubEnv("JWT_SECRET", "Zk4pQ7vR2mX9tL6wB3nH8sD5gY1jF0cA");
  vi.stubEnv("BROWSER_ENABLED", "false");
  vi.stubEnv("N8N_SANDBOX_API_URL", "");
  vi.stubEnv("N8N_SANDBOX_API_KEY", "");
  return getContainer().toolRegistry.getAll().map((tool) => tool.id);
}

afterEach(() => {
  resetContainer();
  vi.unstubAllEnvs();
});

function everyKnownToolId(): Map<string, string> {
  const ids = new Map<string, string>();
  const add = (source: string, list: Iterable<string>) => {
    for (const id of list) if (typeof id === "string" && id.length > 0 && !ids.has(id)) ids.set(id, source);
  };
  add("container registry", containerRegistryIds());
  add("agent policy", Object.values(AGENT_POLICIES).flatMap((policy) => policy.allowedTools));
  add("GOOGLE_WORKSPACE_TOOL_IDS", GOOGLE_WORKSPACE_TOOL_IDS);
  add("GOOGLE_WRITE_TOOL_IDS", GOOGLE_WRITE_TOOL_IDS);
  add("MAPS_TOOL_IDS", MAPS_TOOL_IDS);
  add("INTEGRATION_TOOL_IDS", INTEGRATION_TOOL_IDS);
  add("CAPABILITY_TOOL_IDS", CAPABILITY_TOOL_IDS);
  add("SELF_TOOL_IDS", SELF_TOOL_IDS);
  add("TASK_TOOL_IDS", Object.values(TASK_TOOL_IDS as unknown as Record<string, string> | string[]));
  add("AUTOMATION_LIBRARY_TOOL_IDS", Object.values(AUTOMATION_LIBRARY_TOOL_IDS));
  add("AUTOMATION_PLANNING_TOOL_IDS", Object.values(AUTOMATION_PLANNING_TOOL_IDS));
  add("ALL_BROWSER_TOOL_IDS", ALL_BROWSER_TOOL_IDS);
  add("ALL_MARKETING_TOOL_IDS", ALL_MARKETING_TOOL_IDS);
  add("MEMORY_TOOL_IDS", Object.values(MEMORY_TOOL_IDS));
  add("DESKTOP_CHAT_TOOL_IDS", DESKTOP_CHAT_TOOL_IDS);
  add("SHARED_CONNECTION_TOOLS", Object.keys(SHARED_CONNECTION_TOOLS));
  add(
    "integration catalogue",
    INTEGRATION_CATALOG.flatMap((descriptor) => descriptor.actions.flatMap((action) => (action.toolId ? [action.toolId] : [])))
  );
  add("tool source scan", idsScannedFromToolSources());
  return ids;
}

describe("every tool JARVIS can register or propose is classified", () => {
  it("finds a real, non-trivial set of ids to check (the scan is not blind)", () => {
    const ids = everyKnownToolId();
    expect(ids.size).toBeGreaterThan(80);
    for (const id of ["meta.accounts", "whatsapp.send", "n8n.trigger", "integration.enable", "google.plan.gmail.sendDraft", "maps.search"]) {
      expect(ids.has(id), id).toBe(true);
    }
  });

  it("leaves none UNCLASSIFIED — a new tool must be added to GATED, MANAGEMENT_EXEMPT or NOT_BACKED", () => {
    const unclassified = [...everyKnownToolId()]
      .filter(([id]) => classifyToolForIntegrationState(id).kind === "unclassified")
      .map(([id, source]) => `${id}  (from ${source})`);
    expect(unclassified).toEqual([]);
  });

  it("keeps the three exact-id categories disjoint", () => {
    const gated = new Set(Object.keys(INTEGRATION_STATE_GATED_TOOLS));
    for (const id of [...Object.keys(INTEGRATION_STATE_MANAGEMENT_EXEMPT_TOOLS), ...Object.keys(INTEGRATION_STATE_NOT_BACKED_TOOLS)]) {
      expect(gated.has(id), id).toBe(false);
    }
  });

  it("lists no id that no tool, policy or constant knows — a stale table entry is a lie about coverage", () => {
    const known = everyKnownToolId();
    const stale = [
      ...Object.keys(INTEGRATION_STATE_GATED_TOOLS),
      ...Object.keys(INTEGRATION_STATE_MANAGEMENT_EXEMPT_TOOLS),
      ...Object.keys(INTEGRATION_STATE_NOT_BACKED_TOOLS),
    ].filter((id) => !known.has(id));
    expect(stale).toEqual([]);
  });
});

describe("the tools that reach a provider are gated, on the right integration", () => {
  it("gates every marketing publish tool on meta", () => {
    for (const id of MARKETING_PUBLISH_TOOL_IDS) expect(integrationStateTargetOf(id), id).toBe("meta");
  });

  it("gates every shared-connection Meta/n8n tool on that integration", () => {
    for (const [id, entry] of Object.entries(SHARED_CONNECTION_TOOLS)) {
      if (entry.integration === "meta" || entry.integration === "n8n") expect(integrationStateTargetOf(id), id).toBe(entry.integration);
    }
  });

  it("gates every Google Workspace read and write planner on google", () => {
    for (const id of [...GOOGLE_WORKSPACE_TOOL_IDS, ...GOOGLE_WRITE_TOOL_IDS]) expect(integrationStateTargetOf(id), id).toBe("google");
  });

  it("gates every maps.* tool on google-maps", () => {
    for (const id of MAPS_TOOL_IDS) expect(integrationStateTargetOf(id), id).toBe("google-maps");
  });

  it("exempts every integration-management tool, and gates none of them", () => {
    for (const id of INTEGRATION_TOOL_IDS) {
      expect(classifyToolForIntegrationState(id).kind, id).toBe("management_exempt");
    }
    for (const id of [...CAPABILITY_TOOL_IDS, ...SELF_TOOL_IDS]) {
      expect(classifyToolForIntegrationState(id).kind, id).toBe("management_exempt");
    }
  });
});

describe("the production composition root", () => {
  const container = stripComments(readRepoFile("apps/api/src/services/container.ts"));

  it("hands the SAME composed gate to the executor and to the orchestrator", () => {
    expect(container).toMatch(/accessGate:\s*toolAccessGate/g);
    expect([...container.matchAll(/accessGate:\s*toolAccessGate\b/g)]).toHaveLength(2);
    expect(container).not.toMatch(/accessGate:\s*sharedToolGate\b/);
  });

  it("composes the shared-connection gate BEFORE the integration-state gate", () => {
    expect(container).toMatch(/composeToolAccessGates\(\s*\[\s*sharedToolGate\s*,\s*integrationStateGate\s*\]\s*\)/);
  });

  it("hands the orchestrator the state gate alone, for the agents' direct lookups", () => {
    expect(container).toMatch(/^\s*integrationStateGate,\s*$/m);
  });

  it("reads state strictly in every Google service and the library, never with the lenient read", () => {
    expect(container).toMatch(/integrationState:\s*createStrictEnabledReader\(/);
    expect(container).toMatch(/integrationSwitch:\s*\(userId\)\s*=>\s*\n?\s*integrationStateVerdict\(/);
    expect(stripComments(readRepoFile("apps/api/src/services/google/build-write-service.ts"))).toMatch(/createStrictEnabledReader\(/);
    // The lenient `.get(...).enabled` is gone from the Google paths.
    expect(container).not.toMatch(/\.get\(userId,\s*integration\)\)\s*\.enabled/);
    expect(stripComments(readRepoFile("apps/api/src/services/google/build-write-service.ts"))).not.toMatch(/stateRepo\.get\(/);
  });

  it("builds the one production ToolExecutor with the composed gate", () => {
    const construction = container.match(/new ToolExecutor\(([\s\S]*?)\);\s*\n/);
    expect(construction?.[1]).toMatch(/accessGate:\s*toolAccessGate/);
  });
});
