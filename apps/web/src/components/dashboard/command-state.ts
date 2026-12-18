"use client";

// ---------------------------------------------------------------------------
// What the two dashboard views (home and widgets) both need to know.
//
// Kept in one place so they can never disagree about whether something is
// waiting for approval, or say two different things about the same turn.
// ---------------------------------------------------------------------------

import { useCallback, useEffect, useMemo, useState } from "react";
import type { VoiceState } from "@jarvis/core/voice";
import { listApprovals, type ApprovalRecord } from "@/lib/api";
import { useChatStore } from "@/lib/chat-store";

/** The most recent assistant turn, for the status readout. */
export function useLatestAssistant(): string | null {
  const messages = useChatStore((s) => s.messages);
  return useMemo(() => {
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i];
      if (m?.role === "assistant" && m.content.trim()) return m.content;
    }
    return null;
  }, [messages]);
}

/**
 * Whether the CURRENT CONVERSATION has a write parked on a human decision.
 *
 * Read from the conversation's own messages, the same source the voice store
 * consults, so the Orb and the voice approval rule can never disagree.
 */
export function useConversationPendingAction(): boolean {
  const messages = useChatStore((s) => s.messages);
  return useMemo(() => {
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i];
      if (!m || m.role !== "assistant") continue;
      const pending = (m.metadata as Record<string, unknown> | undefined)?.pendingAction as
        | { state?: string }
        | undefined;
      if (pending) return pending.state === "WAITING_CONFIRMATION";
    }
    return false;
  }, [messages]);
}

/**
 * Pending approvals.
 *
 * Fetched rather than inferred: an approval can be raised by a background
 * worker or in another tab, and the operator needs to see it here even if this
 * conversation knows nothing about it.
 */
export function usePendingApprovals(sending: boolean) {
  const [approvals, setApprovals] = useState<ApprovalRecord[]>([]);

  const loadApprovals = useCallback(async () => {
    const res = await listApprovals("pending", 1, 3);
    // A failure leaves the previous list alone. Blanking the panel on a
    // transient network error would hide a decision that is still waiting.
    if (res.success && Array.isArray(res.data)) setApprovals(res.data);
  }, []);

  useEffect(() => {
    void loadApprovals();
  }, [loadApprovals]);

  // Re-check when a turn finishes: that is when a new approval is most likely
  // to have appeared.
  useEffect(() => {
    if (!sending) void loadApprovals();
  }, [sending, loadApprovals]);

  return { approvals, loadApprovals };
}

/**
 * Surface actions.
 *
 * "Alternatives", "Analyse", "Retry" are PHRASES, not function calls. Each one
 * is sent through `sendMessage` — the same path the composer uses — so a button
 * on a panel reaches the orchestrator, the permission checks and the approval
 * gate exactly as if the user had typed it.
 */
export function useSurfaceIntents(sendMessage: (text: string) => unknown) {
  useEffect(() => {
    const onSurfaceIntent = (event: Event) => {
      const intent = (event as CustomEvent<{ intent?: string }>).detail?.intent;
      if (typeof intent === "string" && intent.trim()) void sendMessage(intent.trim());
    };
    window.addEventListener("jarvis:surface-intent", onSurfaceIntent);
    return () => window.removeEventListener("jarvis:surface-intent", onSurfaceIntent);
  }, [sendMessage]);
}

/** One line, and only ever about something that is actually true. */
export function commandReadout(input: {
  chatError: string | null | undefined;
  awaitingApproval: boolean;
  sending: boolean;
  voiceState: VoiceState;
  voiceNotice: { message: string; benign: boolean } | null;
  latestReply: string | null;
}): { label: string; text: string; tone: "idle" | "busy" | "warn" | "error" } {
  const { chatError, awaitingApproval, sending, voiceState, voiceNotice, latestReply } = input;
  if (chatError) return { label: "Error", text: chatError, tone: "error" };
  if (awaitingApproval)
    return {
      label: "Approval required",
      text: "An action is waiting for your decision. Voice cannot approve it — confirm below.",
      tone: "warn",
    };
  if (sending) return { label: "Working", text: "Routing your request through the agent stack…", tone: "busy" };
  if (voiceState === "transcribing") return { label: "Transcribing", text: "Converting speech to text…", tone: "busy" };
  if (voiceState === "listening") return { label: "Listening", text: "Go ahead — tap the microphone again when you're done.", tone: "busy" };
  if (voiceState === "speaking") return { label: "Speaking", text: "Reading the reply aloud.", tone: "busy" };
  if (voiceNotice) return { label: "Voice", text: voiceNotice.message, tone: voiceNotice.benign ? "idle" : "warn" };
  if (latestReply) return { label: "Last reply", text: latestReply, tone: "idle" };
  return { label: "Ready", text: "Ask a question, or tap the microphone to speak.", tone: "idle" };
}
