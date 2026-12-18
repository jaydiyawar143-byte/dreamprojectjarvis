"use client";

// ---------------------------------------------------------------------------
// Voice mode: everything else steps back and the Orb fills the screen.
//
// It closes itself when the turn is over, and immediately when something needs
// approval, because that can only be decided with the buttons on the page.
// ---------------------------------------------------------------------------

import { useEffect, useRef } from "react";
import { motion, useReducedMotion } from "framer-motion";
import { Headphones, X } from "lucide-react";
import { useVoiceStore } from "@/lib/voice/voice-store";
import { JarvisOrb, type JarvisOrbProps } from "@/components/orb/jarvis-orb";

export function VoiceStage({
  status,
  needsApproval,
  onClose,
}: {
  status: JarvisOrbProps["status"];
  needsApproval: boolean;
  onClose: () => void;
}) {
  const reduced = useReducedMotion();
  const state = useVoiceStore((s) => s.state);
  const transcript = useVoiceStore((s) => s.transcript);
  const notice = useVoiceStore((s) => s.notice);
  const conversationMode = useVoiceStore((s) => s.conversationMode);
  const stopListening = useVoiceStore((s) => s.stopListening);
  const stopSpeaking = useVoiceStore((s) => s.stopSpeaking);
  const cancel = useVoiceStore((s) => s.cancel);

  const started = useRef(false);
  const closeRef = useRef<HTMLButtonElement | null>(null);

  const leave = () => {
    const voice = useVoiceStore.getState();
    if (voice.conversationMode) voice.endConversation();
    // Waiting for permission counts: the microphone would otherwise open a moment later, behind a closed stage.
    if (voice.state === "listening" || voice.state === "requesting-permission") cancel();
    else if (voice.state === "speaking") stopSpeaking();
    onClose();
  };

  useEffect(() => {
    closeRef.current?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") leave();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
    // Bound once; `leave` reads the store at the time of the key press.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (state !== "idle") {
      started.current = true;
      return;
    }
    // A notice is something to read, so it keeps the stage open.
    if (started.current && !conversationMode && !notice) onClose();
  }, [state, conversationMode, notice, onClose]);

  // Only an approval raised DURING this turn closes the stage: one that was
  // already waiting must not stop the reader from talking. The microphone never
  // stays open behind a closed stage.
  const waitingAtOpen = useRef(needsApproval);
  useEffect(() => {
    if (!needsApproval) {
      waitingAtOpen.current = false;
      return;
    }
    if (waitingAtOpen.current) return;
    const voice = useVoiceStore.getState();
    if (voice.conversationMode) voice.endConversation();
    if (voice.state === "listening" || voice.state === "requesting-permission") voice.cancel();
    onClose();
  }, [needsApproval, onClose]);

  const caption =
    notice?.message ??
    {
      listening: "Listening",
      "requesting-permission": "Waiting for microphone access",
      transcribing: "Transcribing",
      processing: "Thinking",
      speaking: "Speaking",
    }[state as string] ??
    "Ready";

  return (
    <motion.div
      data-testid="voice-stage"
      role="dialog"
      aria-modal="true"
      aria-label="Voice mode"
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      transition={{ duration: reduced ? 0 : 0.35 }}
      className="fixed inset-0 z-[60] flex flex-col items-center justify-center gap-6 p-6"
      style={{ background: "radial-gradient(80% 70% at 50% 40%, #1c2b30 0%, #0c1317 60%, #080c0f 100%)" }}
    >
      <motion.div
        initial={reduced ? false : { scale: 0.45 }}
        animate={{ scale: 1 }}
        transition={{ type: "spring", stiffness: 120, damping: 18 }}
        className="aspect-square w-[min(68vh,88vw)]"
      >
        <JarvisOrb status={status} showCaption={false} className="h-full w-full" />
      </motion.div>

      <div className="max-w-xl text-center" role="status" aria-live="polite">
        <p className="font-display text-xl text-sys-text">{caption}</p>
        {transcript && <p className="mt-2 line-clamp-3 text-sm text-sys-dim">{transcript}</p>}
      </div>

      <div className="flex items-center gap-3">
        {state === "listening" && (
          <button
            type="button"
            onClick={() => void stopListening()}
            className="sys-focus rounded-full bg-sys-cyan px-5 py-2.5 text-sm font-medium text-[#171006]"
          >
            I&apos;m done
          </button>
        )}
        <button
          type="button"
          data-testid="hands-free"
          aria-pressed={conversationMode}
          onClick={() => {
            const voice = useVoiceStore.getState();
            if (conversationMode) voice.endConversation();
            else void voice.startConversation();
          }}
          className="sys-focus flex items-center gap-1.5 rounded-full border border-sys-line px-4 py-2.5 text-sm text-sys-text hover:border-sys-cyan/50 aria-pressed:border-sys-ok aria-pressed:text-sys-ok"
        >
          <Headphones size={14} aria-hidden="true" />
          {conversationMode ? "Hands-free is on" : "Hands-free"}
        </button>
        <button
          ref={closeRef}
          type="button"
          onClick={leave}
          className="sys-focus flex items-center gap-1.5 rounded-full border border-sys-line px-4 py-2.5 text-sm text-sys-text hover:border-sys-cyan/50"
        >
          <X size={14} aria-hidden="true" />
          Close
        </button>
      </div>
    </motion.div>
  );
}
