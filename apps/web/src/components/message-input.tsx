"use client";

import { useState, useRef, useEffect } from "react";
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
    <div className="border-t border-gray-800 p-4">
      <VoiceStatus />
      <div className="max-w-3xl mx-auto">
        <div className="flex items-end gap-3 bg-gray-900 rounded-xl border border-gray-700 p-3">
          <textarea
            ref={textareaRef}
            value={value}
            onChange={handleInput}
            onKeyDown={handleKeyDown}
            placeholder={voiceBusy ? "Listening…" : "Message JARVIS..."}
            disabled={disabled || voiceBusy}
            rows={1}
            className="flex-1 bg-transparent text-white placeholder-gray-500 resize-none focus:outline-none text-sm leading-relaxed max-h-[200px]"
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
              className="p-2 bg-indigo-600 hover:bg-indigo-700 disabled:bg-gray-700 disabled:text-gray-500 text-white rounded-lg transition-colors shrink-0"
            >
              <Send size={16} />
            </button>
          )}
        </div>
        <p className="text-xs text-gray-600 mt-2 text-center">
          Enter to send, Shift+Enter for newline
        </p>
      </div>
    </div>
  );
}
