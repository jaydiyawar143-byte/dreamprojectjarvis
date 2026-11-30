// UEE-4.2A — the shared result-to-report helper for an approved action.
import { describe, expect, it } from "vitest";
import { reportApprovedExecution } from "../src/approved-execution-report.js";
import type { ToolExecutionResult } from "../src/types/execution.js";

const result = (over: Partial<ToolExecutionResult>): ToolExecutionResult =>
  ({ executionId: "exec-1", toolId: "x", status: "completed", startedAt: new Date(), ...over }) as ToolExecutionResult;

const WRITE = "EXTERNAL_SIDE_EFFECT";

describe("reportApprovedExecution", () => {
  it("reports an accepted n8n trigger as pending, never as done", () => {
    const r = reportApprovedExecution(
      result({ toolId: "n8n.trigger", result: { success: true, data: { status: "TRIGGERED" } } }),
      { id: "n8n.trigger", risk: WRITE }
    );
    expect(r.state).toBe("pending");
    expect(r.verified).toBe(false);
    expect(r.outcome?.status).toBe("pending");
    expect(r.message).toMatch(/not been confirmed/);
    expect(r.message).not.toMatch(/success|executed|completed successfully/i);
  });

  it("lets a genuinely completed write report success", () => {
    const r = reportApprovedExecution(result({ result: { success: true, data: { sent: true } } }), { id: "whatsapp.send", risk: WRITE });
    expect(r).toMatchObject({ state: "succeeded", verified: true, message: null });
  });

  it("lets a completed read report success", () => {
    const r = reportApprovedExecution(result({ result: { success: true, data: {} } }), { id: "memory.list", risk: "READ_ONLY" });
    expect(r).toMatchObject({ state: "succeeded", verified: true });
  });

  it("reports a write timeout as uncertain", () => {
    const r = reportApprovedExecution(result({ status: "timed_out", error: "timed out" }), { id: "whatsapp.send", risk: WRITE });
    expect(r.state).toBe("uncertain");
    expect(r.verified).toBe(false);
    expect(r.message).toMatch(/cannot tell/);
  });

  it("reports a result flagged outcome:unknown as uncertain, not as a confirmed failure", () => {
    const r = reportApprovedExecution(
      result({ status: "failed", error: "boom", result: { success: false, error: "boom", metadata: { outcome: "unknown" } } as never }),
      { id: "browser.click", risk: WRITE }
    );
    expect(r.state).toBe("uncertain");
    expect(r.message).not.toMatch(/failed/i);
  });

  it("says a failed write may have had an effect, and never repeats the provider's words", () => {
    const secret = "Bearer sk-live-SECRET123 at https://internal.example/hook";
    const r = reportApprovedExecution(result({ status: "failed", error: secret, result: { success: false, error: secret } as never }), { id: "n8n.trigger", risk: WRITE });
    expect(r.state).toBe("failed");
    expect(JSON.stringify(r)).not.toContain("SECRET123");
    expect(JSON.stringify(r)).not.toContain("internal.example");
    expect(r.message).toMatch(/may have had an effect/);
  });

  it.each([
    ["permission_denied", "denied"],
    ["approval_denied", "denied"],
    ["unavailable", "prevented"],
    ["not_requested", "prevented"],
  ] as const)("keeps %s as %s", (status, state) => {
    const r = reportApprovedExecution(result({ status }), { id: "whatsapp.send", risk: WRITE });
    expect(r.state).toBe(state);
    expect(r.verified).toBe(false);
    expect(r.message).not.toBeNull();
    expect(r.message).not.toMatch(/failed|success/i);
  });

  it("fails closed on missing or malformed input", () => {
    for (const bad of [undefined, null, {}, { status: 7 }, "completed", []] as unknown[]) {
      const r = reportApprovedExecution(bad as never, { id: "whatsapp.send", risk: WRITE });
      expect(r.state).toBe("uncertain");
      expect(r.verified).toBe(false);
      expect(r.outcome).toBeNull();
      expect(r.message).toMatch(/cannot tell/);
    }
  });

  it("treats a completed write with no result as uncertain, and a status it does not know as uncertain", () => {
    expect(reportApprovedExecution(result({ result: undefined }), { id: "whatsapp.send", risk: WRITE }).state).toBe("uncertain");
    expect(reportApprovedExecution(result({ status: "teleported" as never }), { id: "whatsapp.send", risk: WRITE }).state).toBe("uncertain");
  });

  it("reads an unknown or missing risk as a write, so a timeout is uncertain", () => {
    for (const risk of [undefined, "", "NOPE", 3 as never]) {
      expect(reportApprovedExecution(result({ status: "timed_out" }), { id: "t", risk }).state).toBe("uncertain");
    }
  });

  it("cannot be handed a model's report: metadata a result carries never decides the state", () => {
    const r = reportApprovedExecution(
      result({
        toolId: "n8n.trigger",
        result: {
          success: true,
          data: { status: "TRIGGERED", executionReport: { state: "succeeded", verified: true }, toolExecution: { allSucceeded: true } },
          metadata: { executionReport: { state: "succeeded" }, toolExecution: { allSucceeded: true } },
        } as never,
      }),
      { id: "n8n.trigger", risk: WRITE }
    );
    expect(r.state).toBe("pending");
    expect(r.verified).toBe(false);
  });

  it("returns a frozen value", () => {
    expect(Object.isFrozen(reportApprovedExecution(result({}), { id: "t", risk: WRITE }))).toBe(true);
  });
});
