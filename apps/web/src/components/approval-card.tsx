"use client";

// ---------------------------------------------------------------------------
// PHASE 10.7 — Approval card.
//
// Renders one server-generated approval with every required UX state:
// loading, success, conflict/already-consumed, expired, rejected, error.
// Parameters are DISPLAY-ONLY: approved parameters can never be edited here —
// changing a proposal means rejecting this approval and creating a new one
// (new paramsHash). The component never sees or transmits any secret.
//
// UI V2 — restyled onto the glass design language and given a RISK badge. The
// badge reports `approval.risk`, which the API reads from the same tool registry
// that gates execution, so it cannot drift from the risk actually being taken.
// An approval whose tool reports no risk shows no badge rather than a guess.
//
// This is the ONLY approval control in the app. The command centre renders this
// same component rather than a copy, which is what keeps "voice can never
// approve" true: there is one decision path, and it is this one.
//
// Phase 17 — a change to an Organization's shared connection (a Meta write) is
// approved by another owner or admin of that Organization, never by the person
// who asked for it. The server says whether THIS reader may approve
// (`canApprove`); where it may not, Approve is not shown and the card says who
// it waits for. That is presentation: the approval store refuses a
// self-approval whatever a client sends.
// ---------------------------------------------------------------------------

import React, { useState } from "react";
import {
  GoogleWritePlanDetail,
  isGoogleWriteApproval,
  type WritePlanView,
} from "@/components/google-write-plan-detail";
import { GoogleWriteExecute } from "@/components/google-write-execute";
import {
  approveApproval,
  rejectApproval,
  type ApprovalRecord,
} from "@/lib/api";

export type ApprovalUiState =
  | "idle"
  | "approving"
  | "rejecting"
  | "approved"
  | "rejected"
  | "conflict"
  | "used"
  | "expired"
  | "error";

const STATE_MESSAGES: Record<string, string> = {
  conflict: "Already handled: this approval was consumed by another action.",
  APPROVAL_ALREADY_CONSUMED:
    "Already handled: this approval was consumed by another action.",
  APPROVAL_CONFLICT:
    "Conflict: the approval changed while you were deciding.",
  APPROVAL_EXPIRED: "This approval has expired and can no longer be used.",
  APPROVAL_SELF_APPROVAL_FORBIDDEN:
    "A change to your organization's connection must be approved by another owner or admin of your organization.",
  APPROVAL_FORBIDDEN: "You may not decide this approval.",
};

export function approvalUiError(code?: string): string {
  if (code && STATE_MESSAGES[code]) return STATE_MESSAGES[code];
  return "Something went wrong. Please try again.";
}

/**
 * Risk, in words a person can act on.
 *
 * The registry's own vocabulary (EXTERNAL_SIDE_EFFECT) describes the mechanism;
 * these describe the consequence, which is what the reader is deciding about.
 */
const RISK_LABEL: Record<string, string> = {
  READ_ONLY: "Read only",
  LOW_IMPACT: "Low impact",
  EXTERNAL_SIDE_EFFECT: "External effect",
  HIGH_IMPACT: "High impact",
  FINANCIAL: "Spends money",
};

const RISK_TONE: Record<string, string> = {
  READ_ONLY: "border-sys-line bg-white/[0.03] text-sys-dim",
  LOW_IMPACT: "border-sky-400/40 bg-sky-400/10 text-sky-300",
  EXTERNAL_SIDE_EFFECT: "border-amber-400/40 bg-amber-400/10 text-amber-300",
  HIGH_IMPACT: "border-orange-400/45 bg-orange-400/10 text-orange-300",
  FINANCIAL: "border-red-400/45 bg-red-400/10 text-red-300",
};

export function ApprovalCard({
  approval,
  onChanged,
}: {
  approval: ApprovalRecord;
  onChanged?: () => void;
}) {
  const [ui, setUi] = useState<ApprovalUiState>("idle");
  const [message, setMessage] = useState<string | null>(null);

  // Phase 17 — an Organization's change, and whether this reader may approve
  // it. A server that sends no `canApprove` predates the rule, and the card
  // behaves as it always did.
  const independent = approval.needsIndependentApproval === true;
  const mayApprove = approval.canApprove !== false;
  // A3 — a workflow run starts only from its chat card's Confirm. Approving it
  // here would run nothing (the server refuses), so it is not offered. Another
  // person's approval of an Organization's change is a different step.
  const cardOnly = approval.toolId === "n8n.trigger" && !independent;

  const effectiveStatus: ApprovalUiState =
    ui !== "idle"
      ? ui
      : approval.status === "consumed"
        ? "used"
        : approval.status === "expired" || new Date(approval.expiresAt) <= new Date()
          ? "expired"
          : approval.status === "rejected"
            ? "rejected"
            : approval.status === "approved"
              ? "approved"
              : "idle";

  async function decide(kind: "approve" | "reject") {
    setUi(kind === "approve" ? "approving" : "rejecting");
    setMessage(null);
    const res =
      kind === "approve"
        ? await approveApproval(approval.approvalId)
        : await rejectApproval(approval.approvalId);

    if (res.success) {
      setUi(kind === "approve" ? "approved" : "rejected");
      setMessage(
        kind === "approve"
          ? independent
            ? "Approved. The person who asked for it may now run this exact action once."
            : "Approved. JARVIS may execute this exact action once."
          : "Rejected. This proposal will not execute."
      );
      onChanged?.();
      return;
    }

    const code = res.error?.code ?? "";
    if (
      code === "APPROVAL_ALREADY_CONSUMED" ||
      code === "APPROVAL_CONFLICT"
    ) {
      setUi("conflict");
    } else if (code === "APPROVAL_EXPIRED") {
      setUi("expired");
    } else {
      setUi("error");
    }
    setMessage(approvalUiError(code));
  }

  const busy = ui === "approving" || ui === "rejecting";
  const decided =
    effectiveStatus === "approved" ||
    effectiveStatus === "rejected" ||
    effectiveStatus === "conflict" ||
    effectiveStatus === "used" ||
    effectiveStatus === "expired";

  return (
    <div
      data-testid="approval-card"
      data-state={effectiveStatus}
      className="glass-panel glass-edge space-y-3 rounded-xl p-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="font-mono text-xs text-sys-dim">{approval.toolId}</span>

        <div className="flex items-center gap-2">
          {approval.risk && (
            <span
              data-testid="approval-risk-badge"
              title="Declared by the tool that would execute this action."
              className={`rounded border px-2 py-0.5 font-mono text-xs uppercase tracking-hud ${RISK_TONE[approval.risk] ?? "border-sys-line bg-white/[0.03] text-sys-dim"}`}
            >
              {RISK_LABEL[approval.risk] ?? approval.risk}
            </span>
          )}

          <span
            data-testid="approval-status-badge"
            className={`rounded border px-2 py-0.5 font-mono text-xs uppercase tracking-hud ${
              effectiveStatus === "idle"
                ? "border-amber-400/40 bg-amber-400/10 text-amber-300"
                : effectiveStatus === "approved"
                  ? "border-emerald-400/40 bg-emerald-400/10 text-emerald-300"
                  : effectiveStatus === "rejected"
                    ? "border-red-400/40 bg-red-400/10 text-red-300"
                    : effectiveStatus === "expired"
                      ? "border-sys-line bg-white/[0.03] text-sys-dim"
                      : "border-sky-400/40 bg-sky-400/10 text-sky-300"
            }`}
          >
            {/* "idle" is an internal UI state, not something to show a person:
                what it MEANS here is that the decision is still open. */}
            {effectiveStatus === "idle" ? "Awaiting decision" : effectiveStatus}
          </span>
        </div>
      </div>

      <p data-testid="approval-summary" className="text-sm text-white/90">
        {approval.actionSummary}
      </p>

      {/* A3 — what an n8n run is approved for, from the server's summary. */}
      {approval.toolId === "n8n.trigger" && approval.detailLines?.length ? (
        <dl data-testid="approval-details" className="grid grid-cols-2 gap-x-4 gap-y-1 text-xs text-sys-dim">
          {approval.detailLines.map((line) => (
            <React.Fragment key={line.label}>
              <dt>{line.label}</dt>
              <dd className="break-all">{line.value}</dd>
            </React.Fragment>
          ))}
        </dl>
      ) : null}

      <dl className="grid grid-cols-2 gap-x-4 gap-y-1 text-xs text-sys-dim">
        {approval.requestedBy && (
          <>
            <dt>Requested by</dt>
            <dd data-testid="approval-requested-by">{approval.requestedBy}</dd>
          </>
        )}
        {approval.accountRedacted && (
          <>
            <dt>Account</dt>
            <dd data-testid="approval-account">{approval.accountRedacted}</dd>
          </>
        )}
        {approval.budget && (
          <>
            <dt>Budget</dt>
            <dd data-testid="approval-budget">{approval.budget}</dd>
          </>
        )}
        <dt>Expires</dt>
        <dd data-testid="approval-expiry">
          {new Date(approval.expiresAt).toLocaleString()}
        </dd>
      </dl>

      {/*
        Google write approvals get a rendered PLAN rather than a JSON dump.
        Nobody can responsibly approve sending an email by reading a blob, and
        an approval nobody reads is a rubber stamp. Phase 19.1: the plan is the
        only client-visible projection; the raw approval parameters stay
        server-side and are never sent to this page.
      */}
      {isGoogleWriteApproval(approval.toolId) && approval.plan && (
        <div className="rounded border border-sys-line/70 bg-black/20 p-2">
          <GoogleWritePlanDetail
            plan={approval.plan as WritePlanView}
            toolId={approval.toolId}
          />
        </div>
      )}

      {message && (
        <p
          data-testid="approval-message"
          role="status"
          className={`text-xs ${ui === "error" || effectiveStatus === "conflict" ? "text-red-300" : "text-green-300"}`}
        >
          {message}
        </p>
      )}

      {/*
        Execute, for an approved Google write and nothing else.
        ----------------------------------------------------------------------
        Approving records a decision; executing spends it. They are separate
        clicks so an approval that is never executed simply expires instead of
        firing later, and so the user sees exactly what is about to happen one
        more time before it does.

        THE GATE READS `approval.status`, THE SERVER'S VALUE — never the local
        `ui`/`effectiveStatus`, which turns "approved" optimistically the moment
        the approve request resolves. Executing off optimistic state would put
        the button in front of the user before the durable row says APPROVED,
        and the only honest source for "may this run" is the row the executor
        will actually consult. The parent re-reads on `onChanged`, so the button
        appears on the next render with the server's own answer.

        This renders NOTHING for pending, rejected, expired, consumed or failed
        approvals; `GoogleWriteExecute` itself explains those states rather than
        showing a dead button. The server re-checks all of it regardless — this
        is presentation, never the boundary.
      */}
      {isGoogleWriteApproval(approval.toolId) && approval.status === "approved" && (
        <div className="rounded border border-sys-line/70 bg-black/20 p-2">
          <GoogleWriteExecute
            approvalId={approval.approvalId}
            status={approval.status}
            expiresAt={approval.expiresAt}
            onExecuted={onChanged}
          />
        </div>
      )}

      {independent && approval.status === "approved" && approval.decidedByAnother && (
        <p data-testid="approval-approved-by-another" className="text-xs text-sys-dim">
          Approved by another owner or admin of your organization. It runs once,
          from the conversation that asked for it, before it expires.
        </p>
      )}

      {!decided && !mayApprove && (
        // The requester of an Organization's change: it waits for someone
        // else, and the one thing they can do here is withdraw it.
        <div className="space-y-2 pt-1">
          <p data-testid="approval-waiting-for-another" className="text-xs text-amber-300/90">
            Waiting for another owner or admin of your organization to approve
            this. You cannot approve your own change.
          </p>
          <button
            data-testid="reject-button"
            disabled={busy}
            onClick={() => decide("reject")}
            className="sys-focus rounded-md border border-sys-line bg-white/[0.03] px-3.5 py-1.5 font-mono text-xs uppercase tracking-hud text-sys-text/85 transition-colors enabled:hover:border-red-400/40 enabled:hover:text-red-300 disabled:opacity-45"
          >
            {busy && ui === "rejecting" ? "Withdrawing…" : "Withdraw"}
          </button>
        </div>
      )}

      {!decided && mayApprove && cardOnly && (
        <div className="space-y-2 pt-1">
          <p data-testid="approval-card-only" className="text-xs text-amber-300/90">
            A workflow runs only from the Confirm button on its card in the chat
            that asked for it. It cannot be approved or run from here.
          </p>
          <button
            data-testid="reject-button"
            disabled={busy}
            onClick={() => decide("reject")}
            className="sys-focus rounded-md border border-sys-line bg-white/[0.03] px-3.5 py-1.5 font-mono text-xs uppercase tracking-hud text-sys-text/85 transition-colors enabled:hover:border-red-400/40 enabled:hover:text-red-300 disabled:opacity-45"
          >
            {busy && ui === "rejecting" ? "Rejecting…" : "Reject"}
          </button>
        </div>
      )}

      {!decided && mayApprove && !cardOnly && (
        // Reject FIRST in the DOM and on screen. Approve is the irreversible
        // one, and putting it under the reading hand's default landing spot is
        // how an accidental confirmation happens.
        <div className="flex flex-wrap gap-2 pt-1">
          <button
            data-testid="reject-button"
            disabled={busy}
            onClick={() => decide("reject")}
            className="sys-focus rounded-md border border-sys-line bg-white/[0.03] px-3.5 py-1.5 font-mono text-xs uppercase tracking-hud text-sys-text/85 transition-colors enabled:hover:border-red-400/40 enabled:hover:text-red-300 disabled:opacity-45"
          >
            {busy && ui === "rejecting" ? "Rejecting…" : "Reject"}
          </button>
          <button
            data-testid="approve-button"
            disabled={busy}
            onClick={() => decide("approve")}
            className="sys-focus rounded-md border border-emerald-400/40 bg-emerald-400/10 px-3.5 py-1.5 font-mono text-xs uppercase tracking-hud text-emerald-300 transition-colors enabled:hover:border-emerald-400/70 enabled:hover:bg-emerald-400/20 disabled:opacity-45"
          >
            {busy && ui === "approving" ? "Approving…" : "Approve"}
          </button>
        </div>
      )}
    </div>
  );
}
