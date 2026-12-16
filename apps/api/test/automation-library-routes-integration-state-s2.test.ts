// ---------------------------------------------------------------------------
// Integration Reliability Stage 2 — the Automations page's sync button, over HTTP.
//
// The route is the "direct REST sync" path: it reaches n8n through the library
// service, never through ToolExecutor, so the executor's gate does not cover it.
// This drives the REAL router and the REAL service over a real socket, with n8n
// faked (every page request recorded) and the user's switch a function.
// ---------------------------------------------------------------------------

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import express from "express";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { integrationDisabledReason, integrationStateUnavailableReason, libraryInstanceKey } from "@jarvis/core";
import { createAutomationLibraryRouter } from "../src/routes/automation-library.js";
import { AutomationLibraryService } from "../src/services/automation-library/library-service.js";
import { accessOver, memoryTenancy } from "./helpers/shared-access.js";
import { fakeN8nCatalog, memoryLibraryStore, type FakeN8nCatalog } from "./helpers/memory-library.js";

const ORG = "org-lib";
const INSTANCE = libraryInstanceKey("https://n8n.internal.example.test")!;
const http = globalThis.fetch.bind(globalThis);

const tokenService = {
  verifyAccessToken: (token: string) => {
    const userId = token.replace(/^tok-/, "");
    return userId ? { userId, role: "owner", email: `${userId}@test.local` } : null;
  },
};

type Verdict = "enabled" | "disabled" | "unavailable";
let server: Server;
let base = "";
let catalog: FakeN8nCatalog;
let service: AutomationLibraryService;
let verdicts: Map<string, Verdict>;
let reserved: { user: number; org: number };

beforeAll(() => {
  const app = express();
  app.use(express.json());
  app.use("/library", (req, res, next) =>
    createAutomationLibraryRouter({ tokenService, automationLibrary: service } as never)(req, res, next)
  );
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => server.close());

beforeEach(() => {
  const tenancy = memoryTenancy({
    owners: { "n8n/rest": ORG },
    members: [
      { userId: "owner-1", tenantId: ORG, role: "owner" },
      { userId: "owner-2", tenantId: ORG, role: "owner" },
    ],
  });
  catalog = fakeN8nCatalog(40);
  verdicts = new Map();
  reserved = { user: 0, org: 0 };
  service = new AutomationLibraryService({
    store: memoryLibraryStore(),
    access: accessOver(tenancy),
    source: { pages: catalog, instanceKey: INSTANCE },
    budget: {
      reserveForUser: async () => { reserved.user += 1; return { allowed: true }; },
      reserveForOrganization: async () => { reserved.org += 1; return { allowed: true }; },
    },
    audit: { log: async () => undefined },
    limits: { pageSize: 10, maxPagesPerRun: 2 },
    integrationSwitch: async (userId) => verdicts.get(userId) ?? "enabled",
  });
});

async function call(userId: string, method: string, path: string, body?: unknown) {
  const response = await http(base + path, {
    method,
    headers: { authorization: `Bearer tok-${userId}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await response.text();
  return { status: response.status, text, body: JSON.parse(text) as { success: boolean; data?: any; error?: { code: string; message: string } } };
}

describe("POST /sync while n8n is switched off", () => {
  it("answers 409 INTEGRATION_DISABLED with the fixed sentence, and contacts nothing", async () => {
    verdicts.set("owner-1", "disabled");
    for (const body of [{}, { continueUntilComplete: true }, { restart: true }]) {
      const res = await call("owner-1", "POST", "/library/sync", body);
      expect(res.status).toBe(409);
      expect(res.body.error).toEqual({ code: "INTEGRATION_DISABLED", message: integrationDisabledReason("n8n") });
    }
    expect(catalog.calls).toEqual([]);
    expect(reserved).toEqual({ user: 0, org: 0 });
  });

  it("answers 503 INTEGRATION_STATE_UNAVAILABLE when the state cannot be verified", async () => {
    verdicts.set("owner-1", "unavailable");
    const res = await call("owner-1", "POST", "/library/sync", {});
    expect(res.status).toBe(503);
    expect(res.body.error).toEqual({ code: "INTEGRATION_STATE_UNAVAILABLE", message: integrationStateUnavailableReason("n8n") });
    expect(catalog.calls).toEqual([]);
  });

  it("still syncs for the user whose switch is on, and for one with no state recorded", async () => {
    verdicts.set("owner-1", "disabled");
    const res = await call("owner-2", "POST", "/library/sync", {});
    expect(res.status).toBe(202);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(catalog.calls.length).toBeGreaterThan(0);
  });

  it("keeps the local reads available: status and the workflow list answer 200 and contact nothing", async () => {
    verdicts.set("owner-1", "disabled");
    expect((await call("owner-1", "GET", "/library/status")).status).toBe(200);
    expect((await call("owner-1", "GET", "/library/workflows")).status).toBe(200);
    expect(catalog.calls).toEqual([]);
  });

  it("leaks nothing: no instance, cursor or provider text in the refusal", async () => {
    verdicts.set("owner-1", "disabled");
    const res = await call("owner-1", "POST", "/library/sync", {});
    expect(res.text).not.toMatch(/n8n\.internal|cursor|instanceKey|org-lib/i);
  });
});
