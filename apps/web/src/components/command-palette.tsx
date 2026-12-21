"use client";

// Ctrl/Cmd+K: jump to a page, start a chat, or open an old conversation.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { MessageSquare, Plus, Search } from "lucide-react";
import { useChatStore } from "@/lib/chat-store";
import { NAV_GROUPS } from "@/components/dashboard/nav";

interface Entry {
  id: string;
  label: string;
  hint: string;
  icon: React.ReactNode;
  run: () => void;
}

export const OPEN_PALETTE_EVENT = "jarvis:open-palette";

export function CommandPalette() {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [cursor, setCursor] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const conversations = useChatStore((s) => s.conversations);
  const loaded = useChatStore((s) => s.conversationsLoaded);
  const loadConversations = useChatStore((s) => s.loadConversations);
  const newConversation = useChatStore((s) => s.newConversation);
  const selectConversation = useChatStore((s) => s.selectConversation);

  const close = useCallback(() => {
    setOpen(false);
    setQuery("");
    setCursor(0);
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setOpen((v) => !v);
      }
    };
    const onOpen = () => setOpen(true);
    window.addEventListener("keydown", onKey);
    window.addEventListener(OPEN_PALETTE_EVENT, onOpen);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener(OPEN_PALETTE_EVENT, onOpen);
    };
  }, []);

  useEffect(() => {
    if (!open) return;
    inputRef.current?.focus();
    if (!loaded) void loadConversations();
  }, [open, loaded, loadConversations]);

  const entries = useMemo<Entry[]>(() => {
    const list: Entry[] = [
      {
        id: "new-chat",
        label: "New chat",
        hint: "Action",
        icon: <Plus size={14} aria-hidden="true" />,
        run: () => {
          newConversation();
          router.push("/chat");
        },
      },
    ];
    for (const group of NAV_GROUPS) {
      for (const item of group.items) {
        if (!item.available) continue;
        const Icon = item.icon;
        list.push({
          id: `page:${item.href}`,
          label: item.label,
          hint: "Page",
          icon: <Icon size={14} aria-hidden="true" />,
          run: () => router.push(item.href),
        });
      }
    }
    for (const c of conversations.slice(0, 50)) {
      list.push({
        id: `chat:${c.id}`,
        label: c.title || "New Conversation",
        hint: "Chat",
        icon: <MessageSquare size={14} aria-hidden="true" />,
        run: () => {
          router.push("/chat");
          void selectConversation(c.id);
        },
      });
    }
    return list;
  }, [conversations, newConversation, router, selectConversation]);

  const needle = query.trim().toLowerCase();
  const shown = needle ? entries.filter((e) => e.label.toLowerCase().includes(needle)) : entries;
  const index = Math.min(cursor, Math.max(0, shown.length - 1));

  const choose = (entry: Entry | undefined) => {
    if (!entry) return;
    close();
    entry.run();
  };

  if (!open) return null;

  return (
    <div className="fixed inset-0 z-[60] flex items-start justify-center px-4 pt-[14vh]" data-testid="command-palette">
      <button
        type="button"
        aria-label="Close search"
        onClick={close}
        className="absolute inset-0 h-full w-full cursor-default bg-black/60 backdrop-blur-sm"
      />
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Search pages and chats"
        className="relative w-full max-w-lg overflow-hidden rounded-2xl border border-white/10 bg-sys-deep/95 shadow-2xl backdrop-blur-2xl"
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.preventDefault();
            close();
          } else if (e.key === "ArrowDown") {
            e.preventDefault();
            setCursor((index + 1) % Math.max(1, shown.length));
          } else if (e.key === "ArrowUp") {
            e.preventDefault();
            setCursor((index - 1 + shown.length) % Math.max(1, shown.length));
          } else if (e.key === "Enter") {
            e.preventDefault();
            choose(shown[index]);
          }
        }}
      >
        <div className="flex items-center gap-2 border-b border-sys-line px-4">
          <Search size={15} className="text-sys-dim" aria-hidden="true" />
          <input
            ref={inputRef}
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setCursor(0);
            }}
            placeholder="Search pages and chats"
            aria-label="Search pages and chats"
            role="combobox"
            aria-expanded="true"
            aria-controls="palette-list"
            aria-activedescendant={shown[index] ? `palette-${shown[index].id}` : undefined}
            className="h-12 w-full bg-transparent text-sm text-sys-text outline-none placeholder:text-sys-dim"
          />
          <kbd className="rounded border border-sys-line px-1.5 py-0.5 text-[10px] text-sys-dim">Esc</kbd>
        </div>
        <ul id="palette-list" role="listbox" className="thin-scroll max-h-[50vh] overflow-y-auto p-2">
          {shown.length === 0 && <li className="px-3 py-6 text-center text-sm text-sys-dim">Nothing matches</li>}
          {shown.map((e, i) => (
            <li
              key={e.id}
              id={`palette-${e.id}`}
              role="option"
              aria-selected={i === index}
              onMouseMove={() => setCursor(i)}
              onClick={() => choose(e)}
              className={`flex cursor-pointer items-center gap-3 rounded-lg px-3 py-2 text-sm ${
                i === index ? "bg-white/[0.08] text-white" : "text-sys-text/80"
              }`}
            >
              <span className="text-sys-dim">{e.icon}</span>
              <span className="min-w-0 flex-1 truncate">{e.label}</span>
              <span className="text-xs text-sys-dim">{e.hint}</span>
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}
