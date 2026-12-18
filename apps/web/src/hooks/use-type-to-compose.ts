"use client";

import { useEffect, useRef, type RefObject } from "react";

function isEditable(el: EventTarget | null): boolean {
  if (!(el instanceof HTMLElement)) return false;
  if (el.isContentEditable) return true;
  return el.closest("input, textarea, select, [contenteditable='true']") !== null;
}

function insideOverlay(el: EventTarget | null): boolean {
  return el instanceof HTMLElement && el.closest("[role=dialog],[role=menu],[aria-modal=true]") !== null;
}

/**
 * Typing or pasting anywhere on the page goes to the composer.
 *
 * Only when the keystroke would otherwise land nowhere: not when the user is
 * already in another field, holding a shortcut modifier, or working in a menu
 * or dialog. Focus moves during `keydown`, so the browser delivers that same
 * character to the composer — nothing is replayed or lost.
 */
export function useTypeToCompose(
  ref: RefObject<HTMLInputElement | HTMLTextAreaElement | null>,
  options: { enabled: boolean; insertText: (text: string) => void }
) {
  // Latest values without re-binding global listeners on every keystroke.
  const latest = useRef(options);
  latest.current = options;

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const { enabled } = latest.current;
      const field = ref.current;
      if (!enabled || !field || e.defaultPrevented || e.isComposing) return;
      if (e.ctrlKey || e.metaKey || e.altKey || e.key.length !== 1) return;
      if (isEditable(e.target) || insideOverlay(e.target)) return;
      // Space activates a focused button or link; leave that alone.
      if (e.key === " " && e.target instanceof HTMLElement && e.target.closest("button, a, [role=button]")) return;
      field.focus();
    };

    const onPaste = (e: ClipboardEvent) => {
      const { enabled, insertText } = latest.current;
      const field = ref.current;
      if (!enabled || !field || e.defaultPrevented) return;
      if (isEditable(e.target) || insideOverlay(e.target)) return;
      const text = e.clipboardData?.getData("text/plain");
      if (!text) return;
      e.preventDefault();
      field.focus();
      insertText(text);
    };

    document.addEventListener("keydown", onKeyDown);
    document.addEventListener("paste", onPaste);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("paste", onPaste);
    };
  }, [ref]);
}
