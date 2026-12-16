// A3 remediation — both places a person approves an n8n run show the approved
// workflow as the server described it.

import React from "react";
import { describe, it, expect, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { ApprovalCard } from "../src/components/approval-card";
import { PendingActionCard, type PendingActionData } from "../src/components/pending-action-card";
import { confirmPendingAction, type ApprovalRecord } from "../src/lib/api";

vi.mock("../src/lib/api", async () => {
  const actual = await vi.importActual<typeof import("../src/lib/api")>("../src/lib/api");
  return { ...actual, approveApproval: vi.fn(), rejectApproval: vi.fn(), confirmPendingAction: vi.fn(), rejectPendingActionApi: vi.fn() };
});

const later = () => new Date(Date.now() + 60_000).toISOString();

const approval = (over: Partial<ApprovalRecord> = {}): ApprovalRecord => ({
  approvalId: "appr1",
  toolId: "n8n.trigger",
  status: "pending",
  createdAt: new Date().toISOString(),
  expiresAt: later(),
  actionSummary: 'Run the n8n workflow "Delete old invoices" once.',
  detailLines: [
    { label: "Workflow", value: "Delete old invoices" },
    { label: "Workflow id", value: "wf-1" },
    { label: "Version", value: "v7" },
    { label: "Connection", value: "0123456789ab" },
    { label: "Payload field names (from the request, not verified)", value: '"recipient", "amount"' },
  ],
  ...over,
});

const pending = (over: Partial<PendingActionData> = {}): PendingActionData => ({
  id: "pa1",
  toolId: "n8n.trigger",
  action: "n8n.trigger",
  params: { name: "Weekly summary email", status: "read-only" },
  riskLevel: "EXTERNAL_SIDE_EFFECT",
  state: "WAITING_CONFIRMATION",
  approvalId: "pa1",
  expiresAt: later(),
  n8nRun: { workflowName: "Delete old invoices", workflowId: "wf-1", version: "v7", connection: "0123456789ab", payloadFields: ["recipient", "amount"] },
  ...over,
});

describe("A3 — Approvals page card", () => {
  it("shows the workflow id, version, connection and payload field names", () => {
    render(<ApprovalCard approval={approval()} />);
    const details = screen.getByTestId("approval-details").textContent ?? "";
    for (const part of ["Delete old invoices", "wf-1", "v7", "0123456789ab", '"recipient", "amount"']) expect(details).toContain(part);
  });

  it("leaves other tools' cards as they were", () => {
    render(<ApprovalCard approval={approval({ toolId: "meta.campaign.create" })} />);
    expect(screen.queryByTestId("approval-details")).toBeNull();
  });
});

describe("A3 — chat confirmation card", () => {
  it("shows the server's destination and none of the model's labels", () => {
    render(<PendingActionCard pendingAction={pending()} conversationId="c" />);
    const text = screen.getByTestId("pending-action-card").textContent ?? "";
    for (const part of ["Run n8n workflow", "Delete old invoices", "wf-1", "v7", "0123456789ab"]) expect(text).toContain(part);
    expect(text).toContain('Payload field names (from the request, not verified): "recipient", "amount"');
    expect(text).toContain('Confirming will trigger the workflow "Delete old invoices".');
    expect(text).not.toContain("Weekly summary email");
    expect(text).not.toContain("read-only");
  });

  it("warns when the destination was not recorded, and still shows no model label", () => {
    render(<PendingActionCard pendingAction={pending({ n8nRun: undefined })} conversationId="c" />);
    const text = screen.getByTestId("pending-action-card").textContent ?? "";
    expect(text).toMatch(/could not be verified/);
    expect(text).not.toContain("Weekly summary email");
    expect(text).not.toContain("read-only");
  });
});

describe("A3 — the card follows the approval chain, as the server states it", () => {
  const text = (over: Partial<PendingActionData>) => {
    render(<PendingActionCard pendingAction={pending(over)} conversationId="c" />);
    return screen.getByTestId("pending-action-card").textContent ?? "";
  };

  it("single approver: confirming triggers it", () => {
    const shown = text({});
    expect(shown).toContain('Confirming will trigger the workflow "Delete old invoices".');
    expect(shown).not.toMatch(/another owner or admin/i);
  });

  it("another approver first: nothing says confirming runs it now", () => {
    const shown = text({ needsIndependentApproval: true });
    expect(shown).not.toContain("Confirming will trigger");
    expect(shown).toContain('Nothing runs until another owner or admin approves it. After that, confirming will trigger the workflow "Delete old invoices".');
    expect(shown).toContain("Needs approval from another owner or admin");
  });

  it("another approver has approved: confirming is the next step", () => {
    const shown = text({ needsIndependentApproval: true, state: "APPROVED" });
    expect(shown).toContain('Confirming will trigger the workflow "Delete old invoices".');
    expect(shown).toContain("Approved by another owner or admin of your organization. Confirm to run it.");
    expect(shown).not.toContain("Needs approval");
  });

  it("does not treat a state alone as someone else's approval", () => {
    expect(text({ state: "APPROVED" })).not.toContain("Approved by another");
  });
});

describe("A3 — only the card's button runs a workflow", () => {
  const show = (over: Partial<PendingActionData> = {}) => {
    render(<PendingActionCard pendingAction={pending(over)} conversationId="c" />);
    return screen.getByTestId("pending-action-card").textContent ?? "";
  };

  it("says so, and offers Confirm", () => {
    expect(show()).toContain("Only this Confirm button runs it. Typing a reply does not.");
    expect(screen.getByTestId("confirm-button")).toBeTruthy();
  });

  it("offers no Confirm, and claims no run, when the workflow could not be verified", () => {
    const text = show({ n8nRun: undefined });
    expect(screen.queryByTestId("confirm-button")).toBeNull();
    expect(screen.getByTestId("reject-button")).toBeTruthy();
    expect(text).not.toContain("will trigger");
    expect(text).not.toContain("Only this Confirm button");
  });

  it("sends the card's own server-issued id", async () => {
    vi.mocked(confirmPendingAction).mockResolvedValue({ success: false, error: { code: "x", message: "stale" } } as never);
    show({ id: "pa-issued-by-server" });
    fireEvent.click(screen.getByTestId("confirm-button"));
    await waitFor(() => expect(confirmPendingAction).toHaveBeenCalledWith("pa-issued-by-server", "c"));
  });
});

describe("A3 — only the chat card starts a run", () => {
  it("offers no Approve for a workflow run on the Approvals page, and says where to confirm", () => {
    render(<ApprovalCard approval={approval()} />);
    expect(screen.queryByTestId("approve-button")).toBeNull();
    expect(screen.getByTestId("reject-button")).toBeTruthy();
    expect(screen.getByTestId("approval-card-only").textContent).toContain("Confirm button on its card in the chat");
  });

  it("keeps Approve for other tools", () => {
    render(<ApprovalCard approval={approval({ toolId: "meta.campaign.create" })} />);
    expect(screen.getByTestId("approve-button")).toBeTruthy();
    expect(screen.queryByTestId("approval-card-only")).toBeNull();
  });

  it("says unknown, and offers no retry, when the Confirm request got no answer", async () => {
    vi.mocked(confirmPendingAction).mockRejectedValue(new Error("offline"));
    render(<PendingActionCard pendingAction={pending()} conversationId="c" />);
    fireEvent.click(screen.getByTestId("confirm-button"));
    await waitFor(() => expect(screen.getByTestId("pending-action-card").getAttribute("data-state")).toBe("UNCERTAIN"));
    expect(screen.getByTestId("pending-action-message").textContent).toContain("may have run");
    expect(screen.queryByTestId("retry-button")).toBeNull();
    expect(screen.queryByTestId("confirm-button")).toBeNull();
  });

  it("treats the client's own network answer the same way", async () => {
    vi.mocked(confirmPendingAction).mockResolvedValue({ success: false, error: { code: "NETWORK_ERROR", message: "Network request failed" } } as never);
    render(<PendingActionCard pendingAction={pending()} conversationId="c" />);
    fireEvent.click(screen.getByTestId("confirm-button"));
    await waitFor(() => expect(screen.getByTestId("pending-action-card").getAttribute("data-state")).toBe("UNCERTAIN"));
  });

  it("offers no retry after a run is refused", async () => {
    vi.mocked(confirmPendingAction).mockResolvedValue({ success: false, error: { code: "PENDING_ACTION_NOT_FOUND", message: "gone" } } as never);
    render(<PendingActionCard pendingAction={pending()} conversationId="c" />);
    fireEvent.click(screen.getByTestId("confirm-button"));
    await waitFor(() => expect(screen.getByTestId("pending-action-card").getAttribute("data-state")).toBe("FAILED"));
    expect(screen.queryByTestId("retry-button")).toBeNull();
  });
});
