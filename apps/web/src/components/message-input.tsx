"use client";

import { useState, useRef, useEffect } from "react";
import { useTypeToCompose } from "@/hooks/use-type-to-compose";
import { useChatStore } from "@/lib/chat-store";
import { Send, Square } from "lucide-react";
import { MicButton, useVoiceLocksComposer } from "./voice/mic-button";
import { VoiceStatus } from "./voice/voice-status";

interface Props {
  disabled: boolean;
  conversationId: string | null;
}

export function MessageInput({ disabled }: Props) {
  const [value, setValue] = useState("");
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  useTypeToCompose(textareaRef, {
    enabled: !disabled,
    insertText: (text) => {
      setValue((prev) => prev + text);
      // Grow the box to the pasted text once it has rendered.
      requestAnimationFrame(() => {
        const el = textareaRef.current;
        if (!el) return;
        el.style.height = "auto";
        el.style.height = el.scrollHeight + "px";
      });
    },
  });
  const sendMessage = useChatStore((s) => s.sendMessage);
  // A voice turn owns the composer while it is capturing or waiting on the
  // pipeline, so a typed message cannot race the spoken one into the same
  // conversation.
  const voiceBusy = useVoiceLocksComposer();
  const lastFailedMessage = useChatStore((s) => s.lastFailedMessage);
  const sending = useChatStore((s) => s.sending);
  /** Blocks a second send before React has re-rendered. See `handleSend`. */
  const sendingRef = useRef(false);
  /**
   * P0 — the controller for the typed turn in flight, and whether the composer
   * is the one that started it. A voice turn also sets the store's `sending`;
   * only a turn this composer started may be stopped here.
   */
  const abortRef = useRef<AbortController | null>(null);
  const [canStop, setCanStop] = useState(false);

  useEffect(() => {
    if (lastFailedMessage && !sending) {
      setValue(lastFailedMessage);
      if (textareaRef.current) {
        textareaRef.current.style.height = "auto";
        textareaRef.current.style.height = textareaRef.current.scrollHeight + "px";
        textareaRef.current.focus();
      }
    }
  }, [lastFailedMessage, sending]);

  async function handleSend() {
    const text = value.trim();
    if (!text || disabled) return;

    // SYNCHRONOUS duplicate guard.
    //
    // `disabled` is derived from store state, which does not change until
    // React re-renders. Two Enter presses in the same tick — a key repeat, a
    // double tap, an Enter landing on the same frame as a click — both read
    // the old value and both send. The store's `sending` flag has the same
    // problem for the same reason.
    //
    // A ref updates immediately, so the second attempt never becomes a
    // request. This is a UX guard, not a correctness guarantee: the backend
    // stays authoritative, and Google writes are idempotent on a key derived
    // from the action and payload hash, so a duplicate that did get through
    // could not produce a second draft.
    if (sendingRef.current) return;
    sendingRef.current = true;

    // P0 — this turn is stoppable. The signal travels with the request and the
    // store classifies its outcome as `cancelled`, which is not an error and
    // leaves nothing on screen to retry.
    const controller = new AbortController();
    abortRef.current = controller;
    setCanStop(true);

    setValue("");
    try {
      await sendMessage(text, { signal: controller.signal });
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = null;
        setCanStop(false);
      }
      sendingRef.current = false;
    }
    if (textareaRef.current) {
      textareaRef.current.style.height = "auto";
    }
  }

  /** Stop the typed turn in flight. Cancellation, never a failure. */
  function handleStop() {
    abortRef.current?.abort();
  }

  function handleKeyDown(e: React.KeyboardEvent) {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      handleSend();
    }
  }

  function handleInput(e: React.ChangeEvent<HTMLTextAreaElement>) {
    setValue(e.target.value);
    const el = e.target;
    el.style.height = "auto";
    el.style.height = Math.min(el.scrollHeight, 200) + "px";
  }

  return (
    <div className="p-4">
      <VoiceStatus />
      <div className="max-w-3xl mx-auto">
        <div className="flex items-end gap-2 rounded-3xl border border-sys-line bg-sys-panel py-2 pl-5 pr-2 shadow-[0_20px_50px_-30px_rgba(0,0,0,0.9)] transition-colors focus-within:border-sys-cyan/50">
          <textarea
            ref={textareaRef}
            value={value}
            onChange={handleInput}
            onKeyDown={handleKeyDown}
            placeholder={voiceBusy ? "Listening…" : "Message JARVIS..."}
            disabled={disabled || voiceBusy}
            rows={1}
            className="min-w-0 flex-1 self-center bg-transparent text-sys-text placeholder:text-sys-dim resize-none focus:outline-none text-sm leading-relaxed max-h-[200px]"
          />
          <MicButton disabled={disabled} />
          {canStop ? (
            <button
              onClick={handleStop}
              aria-label="Stop response"
              title="Stop response"
              className="p-2 bg-red-600 hover:bg-red-700 text-white rounded-lg transition-colors shrink-0"
            >
              <Square size={16} />
            </button>
          ) : (
            <button
              onClick={handleSend}
              aria-label="Send message"
              title="Send message"
              disabled={disabled || voiceBusy || !value.trim()}
              className="p-2.5 bg-sys-cyan text-[#171006] disabled:opacity-35 rounded-full transition-opacity shrink-0"
            >
              <Send size={16} />
            </button>
          )}
        </div>
        <p className="text-xs text-sys-dim/80 mt-2 text-center">
          Enter to send, Shift+Enter for newline
        </p>
      </div>
    </div>
  );
}
