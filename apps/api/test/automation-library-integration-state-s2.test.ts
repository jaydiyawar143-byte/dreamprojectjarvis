// ---------------------------------------------------------------------------
// Integration Reliability Stage 2 — n8n's switch and the library's sync.
//
// The library is synchronized through ONE service (`AutomationLibraryService`)
// that the Automations page's REST route and the `automation.library.sync` tool
// both hold, so the executor's gate alone does not cover the button. The service
// therefore asks the requester's n8n switch itself:
//
//   before a sync or a chain STARTS         refuse, reserve and read nothing
//   before every RUN of a chain             stop with INTEGRATION_DISABLED
//   before every PAGE a run reads           the run fails, pages already stored kept
//
// It cannot recall a request already on the wire, and says so in its sentences.
// Local operations (status, search) never ask.
//
// REAL: the service, the sync engine, the chain driver, the shared-connection
// access rules (over an in-memory tenancy). DOUBLES: the store (the repository's
// semantics, in memory), n8n (a fake catalog that records every page request),
// the budget (counts reservations), the switch (a function the test flips).
// No network, no workflow is touched.
// ---------------------------------------------------------------------------

import { describe, expect, it } from "vitest";
import {
  LIBRARY_CHAIN_STOP_MESSAGES,
  LIBRARY_FAILURE_MESSAGES,
  integrationDisabledReason,
  integrationStateUnavailableReason,
  libraryInstanceKey,
} from "@jarvis/core";
import {
  AutomationLibraryService,
  type LibrarySyncBudgetPort,
} from "../src/services/automation-library/library-service.js";
import { accessOver, memoryTenancy } from "./helpers/shared-access.js";
import { fakeN8nCatalog, memoryLibraryStore, steppingClock } from "./helpers/memory-library.js";

const ORG = "org-lib";
const INSTANCE = libraryInstanceKey("https://n8n.internal.example.test/")!;
const OWNER = "owner-1";
const MEMBER = "member-1";
const OUTSIDER = "outsider-1";

type Verdict = "enabled" | "disabled" | "unavailable";

function harness(options: { workflows?: number; switchFor?: (userId: string, calls: number) => Verdict | "throws"; noSwitch?: boolean } = {}) {
  const tenancy = memoryTenancy({
    owners: { "n8n/rest": ORG },
    members: [
      { userId: OWNER, tenantId: ORG, role: "owner" },
      { userId: MEMBER, tenantId: ORG, role: "member" },
    ],
  });
  const store = memoryLibraryStore();
  const catalog = fakeN8nCatalog(options.workflows ?? 95);
  const clock = steppingClock();
  const budget = { user: 0, org: 0 };
  const budgetPort: LibrarySyncBudgetPort = {
    reserveForUser: async () => { budget.user += 1; return { allowed: true }; },
    reserveForOrganization: async () => { budget.org += 1; return { allowed: true }; },
  };
  const audits: Array<{ userId: string; action: string; result: string; metadata?: Record<string, unknown> }> = [];
  const sleeps: number[] = [];
  const asked: string[] = [];
  const switchFor = options.switchFor ?? (() => "enabled" as const);

  const service = new AutomationLibraryService({
    store,
    access: accessOver(tenancy),
    source: { pages: catalog, instanceKey: INSTANCE },
    budget: budgetPort,
    audit: { log: async (entry) => void audits.push(entry) },
    limits: { pageSize: 10, maxPagesPerRun: 2 },
    now: clock.now,
    sleep: async (ms) => void sleeps.push(ms),
    ...(options.noSwitch
      ? {}
      : {
          integrationSwitch: async (userId: string) => {
            asked.push(userId);
            const verdict = switchFor(userId, catalog.calls.length);
            if (verdict === "throws") throw new Error("state store down: password=hunter2");
            return verdict;
          },
        }),
  });
  return { service, store, catalog, budget, audits, sleeps, asked };
}

describe("starting a sync", () => {
  it("runs when n8n is on — and when no switch is recorded, which reads as on", async () => {
    const h = harness();
    const started = await h.service.requestSync(OWNER);
    expect(started.ok).toBe(true);
    if (started.ok) await started.value.completion;
    expect(h.catalog.calls.length).toBeGreaterThan(0);
  });

  it("is refused when n8n is switched off, before anything is reserved, started or read", async () => {
    const h = harness({ switchFor: () => "disabled" });
    const refused = await h.service.requestSync(OWNER);

    expect(refused).toMatchObject({ ok: false, status: 409, code: "INTEGRATION_DISABLED", message: integrationDisabledReason("n8n") });
    expect(h.catalog.calls).toEqual([]);
    expect(h.budget).toEqual({ user: 0, org: 0 });
    expect(h.audits.at(-1)).toMatchObject({ action: expect.stringContaining("sync"), result: "rejected", metadata: expect.objectContaining({ reason: "integration_disabled" }) });
    const status = await h.service.status(OWNER);
    expect(status.ok && status.value.runs).toEqual([]);
  });

  it("is refused, as unavailable, when the state is corrupt or cannot be read", async () => {
    for (const verdict of ["unavailable", "throws"] as const) {
      const h = harness({ switchFor: () => verdict });
      const refused = await h.service.requestSync(OWNER);
      expect(refused).toMatchObject({ ok: false, status: 503, code: "INTEGRATION_STATE_UNAVAILABLE", message: integrationStateUnavailableReason("n8n") });
      expect(JSON.stringify([refused, h.audits])).not.toContain("hunter2");
      expect(h.catalog.calls).toEqual([]);
      expect(h.budget).toEqual({ user: 0, org: 0 });
    }
  });

  it("refuses a continue-until-complete start the same way, and starts no chain", async () => {
    const h = harness({ switchFor: () => "disabled" });
    const refused = await h.service.startContinuation(OWNER);
    expect(refused).toMatchObject({ ok: false, status: 409, code: "INTEGRATION_DISABLED" });
    expect(h.catalog.calls).toEqual([]);
    expect(h.budget).toEqual({ user: 0, org: 0 });
    const viaPort = await h.service.startSync(OWNER, { continueUntilComplete: true, via: "jarvis" });
    expect(viaPort).toMatchObject({ ok: false, code: "INTEGRATION_DISABLED" });
  });

  it("asks AFTER authorization: a member who may not sync, and an outsider, get the access answer — the switch is never asked", async () => {
    const h = harness({ switchFor: () => "disabled" });
    const member = await h.service.requestSync(MEMBER);
    const outsider = await h.service.requestSync(OUTSIDER);
    expect(member.ok).toBe(false);
    expect(outsider.ok).toBe(false);
    if (!member.ok) expect(member.code).not.toBe("INTEGRATION_DISABLED");
    if (!outsider.ok) expect(outsider.code).not.toBe("INTEGRATION_DISABLED");
    expect(h.asked).toEqual([]);
  });

  it("reads the switch of the user who asked, so one user's switch does not stop another's sync", async () => {
    const h = harness({ switchFor: (userId) => (userId === OWNER ? "disabled" : "enabled") });
    expect((await h.service.requestSync(OWNER)).ok).toBe(false);
    expect(h.asked).toEqual([OWNER]);
  });
});

describe("local library operations stay available while n8n is off", () => {
  it("answers status and search without asking the switch or contacting n8n", async () => {
    const h = harness({ switchFor: () => "disabled" });
    const status = await h.service.status(OWNER);
    const list = await h.service.list(OWNER, {} as never);
    expect(status.ok).toBe(true);
    expect(list.ok).toBe(true);
    expect(h.asked).toEqual([]);
    expect(h.catalog.calls).toEqual([]);
  });
});

describe("a run in progress", () => {
  it("stops reading pages once n8n is switched off, keeps the pages already stored, and does not retry", async () => {
    // On for the start check and the first page; off from the second page.
    const h = harness({ switchFor: (_u, calls) => (calls >= 1 ? "disabled" : "enabled") });
    const started = await h.service.requestSync(OWNER);
    expect(started.ok).toBe(true);
    const outcome = started.ok ? await started.value.completion : null;

    expect(h.catalog.calls).toHaveLength(1);
    expect(outcome).toMatchObject({ status: "FAILED", failureCode: "INTEGRATION_DISABLED", pagesFetched: 1 });
    const status = await h.service.status(OWNER);
    expect(status.ok && status.value.catalog.present).toBeGreaterThan(0);
    expect(status.ok && status.value.runs[0]?.failure?.code).toBe("INTEGRATION_DISABLED");
    expect(JSON.stringify(status)).toContain("A request already sent to n8n may still finish");
  });
});

describe("a chain in progress", () => {
  const sentence = LIBRARY_CHAIN_STOP_MESSAGES.INTEGRATION_DISABLED;

  it("checks the switch before every run, and stops starting new ones once n8n is off", async () => {
    // Run 1 reads two pages (calls 0,1). From the third request on n8n is off.
    const h = harness({ switchFor: (_u, calls) => (calls >= 2 ? "disabled" : "enabled") });
    const started = await h.service.startContinuation(OWNER);
    expect(started.ok).toBe(true);
    const outcome = started.ok && started.value.completion ? await started.value.completion : null;

    expect(outcome).toMatchObject({ status: "STOPPED", stopCode: "INTEGRATION_DISABLED", runs: 1 });
    expect(h.catalog.calls).toHaveLength(2);
    // The second run was never begun, and the chain claimed no second budget slot for it.
    expect(h.budget.org).toBe(1);
    expect(sentence).toMatch(/already sent to n8n may still finish/);
    const status = await h.service.status(OWNER);
    expect(status.ok && status.value.continuation?.stop?.code).toBe("INTEGRATION_DISABLED");
    expect(status.ok && status.value.continuation?.stop?.message).toBe(sentence);
  });

  it("stops, without retrying, when n8n is switched off in the middle of a run", async () => {
    const h = harness({ switchFor: (_u, calls) => (calls >= 1 ? "disabled" : "enabled") });
    const started = await h.service.startContinuation(OWNER);
    const outcome = started.ok && started.value.completion ? await started.value.completion : null;
    expect(outcome).toMatchObject({ status: "STOPPED", stopCode: "RUN_FAILED", failureCode: "INTEGRATION_DISABLED" });
    expect(h.sleeps).toEqual([]);
    expect(h.catalog.calls).toHaveLength(1);
  });

  it("stops when the state cannot be verified, and says that rather than 'disabled'", async () => {
    const h = harness({ switchFor: (_u, calls) => (calls >= 2 ? "throws" : "enabled") });
    const started = await h.service.startContinuation(OWNER);
    const outcome = started.ok && started.value.completion ? await started.value.completion : null;
    expect(outcome).toMatchObject({ status: "STOPPED", stopCode: "INTEGRATION_STATE_UNAVAILABLE" });
    expect(JSON.stringify(h.audits)).not.toContain("hunter2");
  });

  it("is not resumed automatically — and a NEW chain, after n8n is back on, continues from the stored place", async () => {
    let backOn = false;
    // Run 1 reads two pages (offsets 0 and 10) with n8n on; then it is off until `backOn`.
    const h = harness({ switchFor: (_u, calls) => (calls >= 2 && !backOn ? "disabled" : "enabled") });

    const first = await h.service.startContinuation(OWNER);
    const stopped = first.ok && first.value.completion ? await first.value.completion : null;
    expect(stopped).toMatchObject({ status: "STOPPED", stopCode: "INTEGRATION_DISABLED" });
    expect(h.catalog.calls.map((call) => call.offset)).toEqual([0, 10]);

    // Nothing runs on its own while it is off, and nothing runs on its own when it comes back.
    backOn = true;
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(h.catalog.calls).toHaveLength(2);

    // Only a new, explicit start continues — from the first page NOT yet stored, never from page one.
    const again = await h.service.startContinuation(OWNER);
    expect(again.ok).toBe(true);
    const outcome = again.ok && again.value.completion ? await again.value.completion : null;
    expect(outcome?.status).toBe("COMPLETE");
    const offsets = h.catalog.calls.map((call) => call.offset);
    expect(offsets[2]).toBe(20);
    expect(offsets.filter((offset) => offset === 0)).toHaveLength(1);
  });
});

describe("the sentences", () => {
  it("are fixed and carry nothing from n8n or the state store", () => {
    for (const text of [
      LIBRARY_FAILURE_MESSAGES.INTEGRATION_DISABLED,
      LIBRARY_FAILURE_MESSAGES.INTEGRATION_STATE_UNAVAILABLE,
      LIBRARY_CHAIN_STOP_MESSAGES.INTEGRATION_DISABLED,
      LIBRARY_CHAIN_STOP_MESSAGES.INTEGRATION_STATE_UNAVAILABLE,
    ]) {
      expect(text).not.toMatch(/https?:|\{|\}|password|undefined/i);
    }
  });
});

describe("a service built without the switch behaves as before", () => {
  it("syncs normally", async () => {
    const h = harness({ noSwitch: true });
    const started = await h.service.requestSync(OWNER);
    expect(started.ok).toBe(true);
    if (started.ok) await started.value.completion;
    expect(h.catalog.calls.length).toBeGreaterThan(0);
    expect(h.asked).toEqual([]);
  });
});
