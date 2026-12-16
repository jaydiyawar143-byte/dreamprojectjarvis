// ---------------------------------------------------------------------------
// UEE-4.2A.1 — the Confirm card shows what the SERVER says happened.
//
// An accepted n8n trigger comes back as a `completed` result with
// `success: true`; the server's report says `pending`. The card used to read
// only the result and say "Executed successfully!". These tests pin the card to
// the report: success only for a confirmed success, fixed words for everything
// else, and a safe reading of a report that is missing or malformed.
// ---------------------------------------------------------------------------

import React from "react";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";

vi.mock("../src/lib/api", async () => {
  const actual = await vi.importActual<typeof import("../src/lib/api")>("../src/lib/api");
  return { ...actual, confirmPendingAction: vi.fn(), rejectPendingActionApi: vi.fn() };
});

import * as api from "../src/lib/api";
import { PendingActionCard, type PendingActionData } from "../src/components/pending-action-card";
import { readExecutionVerdict } from "../src/lib/execution-verdict";

const mocked = vi.mocked(api);
const ok = <T,>(data: T) => ({ success: true as const, data, timestamp: new Date().toISOString() });

const action = (toolId: string): PendingActionData => ({
  id: "pa-9",
  toolId,
  action: "Run it",
  params: {},
  riskLevel: "EXTERNAL_SIDE_EFFECT",
  state: "WAITING_CONFIRMATION",
  approvalId: "pa-9",
  expiresAt: new Date(Date.now() + 60_000).toISOString(),
  // A3 — a workflow run can be confirmed only with the server's record of it.
  ...(toolId === "n8n.trigger" ? { n8nRun: { workflowName: "Daily report", workflowId: "wf-1", version: "v1", connection: "0123456789ab", payloadFields: [] } } : {}),
});

const counts = { total: 1, succeeded: 0, failed: 0, pending: 0, uncertain: 0, denied: 0, prevented: 0, unknown: 0 };
const report = (state: string, message: string | null, verified = false) => ({ state, verified, counts, allSucceeded: verified, allFailed: false, mixed: false, message });
const response = (state: string, message: string | null, execution: Record<string, unknown>, verified = false) => ({
  pendingAction: {},
  executionResult: execution,
  executionState: state,
  executionVerified: verified,
  executionReport: report(state, message, verified),
});

const accepted = { status: "completed", result: { success: true, data: { status: "TRIGGERED" } } };
const text = () => screen.getByTestId("pending-action-message").textContent ?? "";
const card = () => screen.getByTestId("pending-action-card");
const SUCCESS = /success|executed|completed/i;

async function confirm(toolId: string, data: unknown) {
  mocked.confirmPendingAction.mockResolvedValue(ok(data as never));
  render(<PendingActionCard pendingAction={action(toolId)} conversationId="conv-1" />);
  fireEvent.click(screen.getByTestId("confirm-button"));
  await waitFor(() => expect(card().getAttribute("data-state")).not.toBe("EXECUTING"));
}

beforeEach(() => vi.clearAllMocks());

describe("the card believes the server's report", () => {
  it("succeeded and verified: says it was executed", async () => {
    await confirm("whatsapp.send", response("succeeded", null, { status: "completed", result: { success: true } }, true));
    expect(card().getAttribute("data-state")).toBe("EXECUTED");
    expect(text()).toBe("Executed successfully!");
  });

  it("pending (an accepted n8n trigger): never says success, even though the result says success", async () => {
    await confirm("n8n.trigger", response("pending", "The action was accepted, but it has not been confirmed as complete. I cannot say it finished.", accepted));
    expect(card().getAttribute("data-state")).toBe("ACCEPTED");
    expect(text()).toMatch(/not been confirmed/);
    expect(text()).not.toMatch(SUCCESS);
    expect(screen.queryByText("Executed")).toBeNull();
    expect(screen.queryByTestId("retry-button")).toBeNull();
  });

  it("uncertain: says it cannot tell, never success, and offers no retry", async () => {
    await confirm("whatsapp.send", response("uncertain", "I cannot tell whether the action happened. I have not reported it as done. Check before trying again.", { status: "timed_out", error: "The tool timed out." }));
    expect(card().getAttribute("data-state")).toBe("UNCERTAIN");
    expect(text()).toMatch(/cannot tell/);
    expect(text()).not.toMatch(SUCCESS);
    expect(screen.queryByTestId("retry-button")).toBeNull();
  });

  it("failed: shows the server's sentence and the tool's own safe reason, never success", async () => {
    const reason = "That memory changed after you chose it, so nothing was changed.";
    await confirm("memory.correct", response("failed", "The action failed.", { status: "failed", error: reason, result: { success: false, error: reason } }));
    expect(card().getAttribute("data-state")).toBe("FAILED");
    expect(text()).toBe(`The action failed. ${reason}`);
    expect(text()).not.toMatch(/executed|successfully/i);
  });

  it("denied: shows it was refused, not that it failed or succeeded", async () => {
    await confirm("whatsapp.send", response("denied", "The action was refused, so it was not run.", { status: "permission_denied" }));
    expect(card().getAttribute("data-state")).toBe("FAILED");
    expect(text()).toBe("The action was refused, so it was not run.");
    expect(text()).not.toMatch(SUCCESS);
  });

  it("prevented: shows nothing was done", async () => {
    await confirm("whatsapp.send", response("prevented", "The action could not be run, so nothing was done.", { status: "unavailable" }));
    expect(text()).toMatch(/nothing was done/);
    expect(text()).not.toMatch(SUCCESS);
  });

  it("uses fixed words when the report carries no sentence", async () => {
    await confirm("n8n.trigger", response("pending", null, accepted));
    expect(text()).toMatch(/accepted/);
    expect(text()).not.toMatch(SUCCESS);
  });

  it("a desktop action that the server confirmed still says what the computer reported", async () => {
    const said = "Windows started Notepad. JARVIS cannot see the screen, so check it on the computer.";
    await confirm("desktop.app.launch", response("succeeded", null, { status: "completed", result: { success: true, data: { outcome: "succeeded", message: said } } }, true));
    expect(text()).toBe(said);
  });
});

describe("a report that is missing or malformed is never read as success", () => {
  it.each([
    ["an unknown state", { executionState: "great", executionVerified: true }],
    ["a state of the wrong type", { executionState: 7, executionVerified: true }],
    ["a report that is not an object", { executionState: "succeeded", executionVerified: true, executionReport: "ok" }],
    ["a report that disagrees with the state", { executionState: "succeeded", executionVerified: true, executionReport: report("pending", "x") }],
    ["a succeeded state that is not verified", { executionState: "succeeded", executionVerified: false }],
    ["a verified flag the report denies", { executionState: "succeeded", executionVerified: true, executionReport: report("succeeded", null, false) }],
  ])("%s → not confirmed, no crash", async (_label, extra) => {
    await confirm("n8n.trigger", { pendingAction: {}, executionResult: accepted, ...extra });
    expect(["UNCERTAIN", "ACCEPTED"]).toContain(card().getAttribute("data-state"));
    expect(text()).not.toMatch(SUCCESS);
  });

  it("an oversized or non-text report sentence is replaced by fixed words", async () => {
    await confirm("n8n.trigger", { pendingAction: {}, executionResult: accepted, executionState: "pending", executionVerified: false, executionReport: report("pending", "x".repeat(5000)) });
    expect(text().length).toBeLessThan(200);
    await waitFor(() => expect(card().getAttribute("data-state")).toBe("ACCEPTED"));
  });

  it("no report at all (an older server): the previous reading holds for an ordinary success", async () => {
    await confirm("memory.forget", { pendingAction: {}, executionResult: { status: "completed", result: { success: true } } });
    expect(text()).toBe("Executed successfully!");
  });

  it("no report, but the result is the accepted-only shape: not success", async () => {
    await confirm("n8n.trigger", { pendingAction: {}, executionResult: accepted });
    expect(card().getAttribute("data-state")).toBe("ACCEPTED");
    expect(text()).not.toMatch(SUCCESS);
  });

  it("a report that says succeeded cannot override a result that did not complete", async () => {
    await confirm("whatsapp.send", response("succeeded", null, { status: "failed", error: "It did not work out." }, true));
    expect(card().getAttribute("data-state")).toBe("FAILED");
    expect(text()).not.toMatch(/executed|successfully/i);
  });

  it("no execution and no report: approved but nothing was run", async () => {
    await confirm("meta.campaign.pause", { pendingAction: {} });
    expect(text()).toBe("Approved, but nothing was run.");
  });
});

describe("readExecutionVerdict", () => {
  it("is absent for anything that is not a response object, and invalid when a field is present and wrong", () => {
    for (const bad of [undefined, null, "x", 3, [], {}]) expect(readExecutionVerdict(bad)).toEqual({ kind: "absent" });
    expect(readExecutionVerdict({ executionVerified: true })).toEqual({ kind: "invalid" });
    expect(readExecutionVerdict({ executionState: null })).toEqual({ kind: "invalid" });
  });

  it("confirms only a verified success", () => {
    expect(readExecutionVerdict({ executionState: "succeeded", executionVerified: true })).toMatchObject({ kind: "report", confirmed: true });
    expect(readExecutionVerdict({ executionState: "pending", executionVerified: true })).toMatchObject({ kind: "report", confirmed: false });
  });
});
