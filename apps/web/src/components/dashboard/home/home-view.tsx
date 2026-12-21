"use client";

// ---------------------------------------------------------------------------
// The home view: the Orb, what needs a decision, and one place to type.
//
// Everything on it is read from the same endpoints the widgets use, and a
// section with nothing to report says so rather than filling the space.
// ---------------------------------------------------------------------------

import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { AnimatePresence, motion, useReducedMotion } from "framer-motion";
import { ArrowUp, ChevronDown, MessageSquare, Mic, ShieldAlert } from "lucide-react";
import { useTypeToCompose } from "@/hooks/use-type-to-compose";
import { useChatStore } from "@/lib/chat-store";
import { useVoiceStore } from "@/lib/voice/voice-store";
import { useOptionalUser } from "@/lib/auth";
import { useSurfaceStore } from "@/lib/surface-store";
import { JarvisOrb } from "@/components/orb/jarvis-orb";
import { ApprovalCard } from "@/components/approval-card";
import { AttachButton, AttachmentList, type AttachedFile } from "../attach-button";
import {
  commandReadout,
  useConversationPendingAction,
  useLatestAssistant,
  usePendingApprovals,
  useSurfaceIntents,
} from "../command-state";
import { OrbRings } from "./orb-rings";
import { TodayRail } from "./today-rail";
import { TranscriptPanel } from "./transcript-panel";
import { VoiceStage } from "./voice-stage";

export function greetingFor(hour: number): string {
  if (hour < 12) return "Good morning";
  if (hour < 17) return "Good afternoon";
  return "Good evening";
}

export function HomeView({ switcher }: { switcher?: ReactNode }) {
  const router = useRouter();
  const user = useOptionalUser();
  const reduced = useReducedMotion();

  const [draft, setDraft] = useState("");
  const [attachments, setAttachments] = useState<AttachedFile[]>([]);
  const [openApproval, setOpenApproval] = useState<string | null>(null);
  const [voiceOpen, setVoiceOpen] = useState(false);
  // Read on the client only: the server does not know the reader's hour.
  const [hour, setHour] = useState<number | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useTypeToCompose(inputRef, {
    enabled: !voiceOpen,
    insertText: (text) => setDraft((prev) => prev + text.replace(/\s*\n+\s*/g, " ")),
  });

  const sending = useChatStore((s) => s.sending);
  const chatError = useChatStore((s) => s.error);
  const sendMessage = useChatStore((s) => s.sendMessage);
  const hasConversation = useChatStore((s) => s.messages.length > 0);
  // The rail, and so the transcript under it, only exists from 1180px; below that the reply stays in the readout.
  const [wide, setWide] = useState(false);
  useEffect(() => {
    if (typeof window.matchMedia !== "function") return;
    const query = window.matchMedia("(min-width: 1180px)");
    const update = () => setWide(query.matches);
    update();
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, []);
  const [transcriptHidden, setTranscriptHidden] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const showTranscript = wide && hasConversation && !transcriptHidden;
  // Sending from here means the person wants to see the answer; a new
  // conversation starts with the panel open again.
  useEffect(() => {
    if (sending || !hasConversation) setTranscriptHidden(false);
  }, [sending, hasConversation]);

  const voiceState = useVoiceStore((s) => s.state);
  const voiceNotice = useVoiceStore((s) => s.notice);
  const voiceAvailable = useVoiceStore((s) => s.available);
  const checkVoice = useVoiceStore((s) => s.checkAvailability);
  const startListening = useVoiceStore((s) => s.startListening);

  const latestReply = useLatestAssistant();
  const conversationPending = useConversationPendingAction();
  const { approvals, loadApprovals } = usePendingApprovals(sending);
  useSurfaceIntents(sendMessage);

  useEffect(() => {
    void checkVoice();
  }, [checkVoice]);

  useEffect(() => {
    setHour(new Date().getHours());
    useSurfaceStore.getState().setDashboardCustomizing(false);
  }, []);

  const awaitingApproval = approvals.length > 0 || conversationPending;
  const status = useMemo(
    () => ({ thinking: sending, awaitingApproval, failed: Boolean(chatError) }),
    [sending, awaitingApproval, chatError]
  );

  const readout = commandReadout({
    chatError,
    awaitingApproval,
    sending,
    voiceState,
    voiceNotice,
    // The reply is in the transcript, so the line under the Orb stays a status.
    latestReply: showTranscript ? null : latestReply,
  });
  const toneClass = {
    idle: "text-sys-dim",
    busy: "text-sys-cyan-soft",
    warn: "text-amber-300/90",
    error: "text-sys-danger",
  }[readout.tone];

  const firstName = user?.name?.trim().split(/\s+/)[0];
  const greeting = `${hour === null ? "Hello" : greetingFor(hour)}${firstName ? `, ${firstName}` : ""}.`;

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    const text = draft.trim();
    if (!text || sending) return;
    setDraft("");
    await sendMessage(text);
  };

  /** One gentle entrance, in reading order. */
  const enter = (step: number) =>
    reduced
      ? {}
      : {
          initial: { opacity: 0, y: 10 },
          animate: { opacity: 1, y: 0 },
          transition: { duration: 0.5, delay: step * 0.12, ease: "easeOut" as const },
        };

  return (
    <section
      data-testid="command-center"
      aria-label="JARVIS command centre"
      className="flex h-full min-h-0 w-full overflow-hidden"
      style={{ background: "radial-gradient(90% 70% at 42% 24%, #1c2b30 0%, #0c1317 55%, #080c0f 100%)" }}
    >
      <div className="relative flex min-h-0 min-w-0 flex-1 flex-col items-center px-4 pb-6 pt-3 sm:px-8 sm:pb-10">
        <div className="flex w-full shrink-0 items-center justify-end gap-2">
          {/* Below 1180px there is no right rail, so the conversation opens as
              a drawer from here instead. */}
          {!wide && hasConversation && (
            <button
              type="button"
              onClick={() => setDrawerOpen(true)}
              data-testid="open-transcript-drawer"
              className="sys-focus flex items-center gap-1.5 rounded-full border border-sys-line px-3 py-1.5 text-xs text-sys-text transition-colors hover:border-sys-cyan/50"
            >
              <MessageSquare size={13} aria-hidden="true" />
              Conversation
            </button>
          )}
          {switcher}
        </div>
        {!wide && drawerOpen && (
          <div className="fixed inset-0 z-50" data-testid="transcript-drawer">
            <button
              type="button"
              aria-label="Close conversation"
              onClick={() => setDrawerOpen(false)}
              className="absolute inset-0 h-full w-full cursor-default bg-black/60"
            />
            <div className="absolute inset-y-0 right-0 flex w-[min(92vw,26rem)] flex-col border-l border-sys-line bg-sys-deep shadow-2xl">
              <TranscriptPanel onClose={() => setDrawerOpen(false)} />
            </div>
          </div>
        )}

        {/* The Orb takes whatever height is left, so nothing below it is ever
            pushed off the screen. */}
        <motion.div {...enter(0)} className="flex min-h-0 w-full flex-1 items-center justify-center py-2">
          {!voiceOpen && (
            <div className="relative aspect-square h-full max-h-[min(30rem,100%)]">
              <OrbRings busy={sending} />
              <JarvisOrb status={status} showCaption={false} className="absolute inset-[9%]" />
            </div>
          )}
        </motion.div>

        <motion.div {...enter(1)} className="w-full shrink-0 text-center">
          <h1 className="font-display text-2xl font-medium tracking-tight text-sys-text sm:text-3xl">
            {greeting}
          </h1>
          <p
            data-testid="command-readout"
            role="status"
            aria-live="polite"
            className={`mx-auto mt-1.5 line-clamp-2 max-w-xl text-sm ${toneClass}`}
          >
            {readout.text}
          </p>
          {latestReply && !showTranscript ? (
            <button
              type="button"
              onClick={() => router.push("/chat")}
              className="sys-focus mt-1 text-xs text-sys-dim underline decoration-dotted underline-offset-4 hover:text-sys-text"
            >
              Full conversation
            </button>
          ) : null}
        </motion.div>

        {approvals.length > 0 && (
          <motion.div
            {...enter(2)}
            data-testid="command-approvals"
            aria-label="Actions awaiting your approval"
            className="mt-4 max-h-[38%] w-full max-w-2xl shrink-0 overflow-y-auto"
          >
            <p className="mb-2 flex items-center gap-2 text-xs text-sys-cyan">
              <ShieldAlert size={14} aria-hidden="true" />
              <span>Action requires approval</span>
            </p>
            <ul className="space-y-2">
              <AnimatePresence initial={false}>
                {approvals.map((approval) => {
                  const open = openApproval === approval.approvalId;
                  return (
                    <motion.li
                      key={approval.approvalId}
                      layout={!reduced}
                      exit={reduced ? { opacity: 0 } : { opacity: 0, x: 40, height: 0 }}
                      transition={{ duration: 0.3 }}
                      className="overflow-hidden rounded-2xl border border-sys-line bg-sys-panel"
                    >
                      <button
                        type="button"
                        data-testid="review-approval"
                        aria-expanded={open}
                        onClick={() => setOpenApproval(open ? null : approval.approvalId)}
                        className="sys-focus flex w-full items-center gap-3 px-4 py-3 text-left"
                      >
                        <span className="min-w-0 flex-1 truncate text-sm text-sys-text">
                          {approval.actionSummary}
                        </span>
                        <span className="flex shrink-0 items-center gap-1 rounded-full bg-sys-cyan px-3 py-1 text-xs font-medium text-[#171006]">
                          Review
                          <ChevronDown
                            size={12}
                            aria-hidden="true"
                            className={open ? "rotate-180" : ""}
                          />
                        </span>
                      </button>
                      {/* The one approval control in the app, unchanged. */}
                      {open && (
                        <div className="border-t border-sys-line p-2">
                          <ApprovalCard approval={approval} onChanged={() => void loadApprovals()} />
                        </div>
                      )}
                    </motion.li>
                  );
                })}
              </AnimatePresence>
            </ul>
            <p className="mt-2 text-center text-xs text-sys-dim">
              Voice can never approve an action ·{" "}
              <button
                type="button"
                onClick={() => router.push("/approvals")}
                className="sys-focus underline decoration-dotted underline-offset-4 hover:text-sys-text"
              >
                All approvals
              </button>
            </p>
          </motion.div>
        )}

        <motion.form
          {...enter(3)}
          onSubmit={submit}
          data-testid="command-bar"
          className="mt-5 w-full max-w-2xl shrink-0"
        >
          <AttachmentList
            attachments={attachments}
            onRemove={(id) => setAttachments((prev) => prev.filter((a) => a.id !== id))}
          />
          <div className="flex items-center gap-1.5 rounded-full border border-sys-line bg-sys-panel py-2 pl-2 pr-2 shadow-[0_20px_50px_-30px_rgba(0,0,0,0.9)] transition-colors focus-within:border-sys-cyan/50">
            <AttachButton attachments={attachments} onChange={setAttachments} disabled={sending} />
            <label htmlFor="command-input" className="sr-only">
              Message JARVIS
            </label>
            <input
              id="command-input"
              ref={inputRef}
              data-testid="command-input"
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              placeholder="Tell Jarvis what to do"
              autoComplete="off"
              disabled={sending}
              className="min-w-0 flex-1 bg-transparent text-sm text-sys-text placeholder:text-sys-dim focus:outline-none disabled:opacity-60"
            />
            {/* Hidden, not disabled, when this deployment has voice off. */}
            {voiceAvailable !== false && (
              <button
                type="button"
                data-testid="speak-button"
                disabled={sending}
                onClick={() => {
                  setVoiceOpen(true);
                  // Reopening during a turn only shows it; it starts nothing.
                  if (voiceState === "idle" || voiceState === "error" || voiceState === "permission-denied") {
                    void startListening();
                  }
                }}
                className="sys-focus flex h-9 shrink-0 items-center gap-1.5 rounded-full border border-sys-line px-3 text-xs text-sys-text transition-colors enabled:hover:border-sys-cyan/50 disabled:opacity-40"
              >
                <Mic size={14} aria-hidden="true" />
                Speak
              </button>
            )}
            <button
              type="submit"
              data-testid="command-send"
              disabled={!draft.trim() || sending}
              aria-label="Send message"
              className="sys-focus flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-sys-cyan text-[#171006] transition-opacity disabled:opacity-35"
            >
              <ArrowUp size={16} aria-hidden="true" />
            </button>
          </div>
        </motion.form>
      </div>

      <TodayRail
        hasConversation={hasConversation}
        onShowConversation={() => setTranscriptHidden(false)}
      >
        {showTranscript ? <TranscriptPanel onClose={() => setTranscriptHidden(true)} /> : null}
      </TodayRail>

      <AnimatePresence>
        {voiceOpen && (
          <VoiceStage
            status={status}
            needsApproval={awaitingApproval}
            onClose={() => setVoiceOpen(false)}
          />
        )}
      </AnimatePresence>
    </section>
  );
}
