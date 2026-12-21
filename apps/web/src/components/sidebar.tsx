"use client";

import { useEffect, useRef, useState } from "react";
import { Archive, ArchiveRestore, MessageSquare, MoreHorizontal, Pencil, Pin, PinOff, Plus, Search, Trash2 } from "lucide-react";
import { useChatStore } from "@/lib/chat-store";
import type { Conversation } from "@/lib/api";
import { useUiPrefs } from "@/lib/ui-prefs";

type Menu = { id: string; archived: boolean } | null;

function ConversationRow({
  conv,
  active,
  archived,
  onOpenMenu,
  menuOpen,
  renaming,
  onRenameDone,
  confirmingDelete,
  pinned,
  onTogglePin,
  onArchived,
}: {
  conv: Conversation;
  active: boolean;
  archived: boolean;
  onOpenMenu: (open: boolean) => void;
  menuOpen: boolean;
  renaming: boolean;
  onRenameDone: () => void;
  confirmingDelete: boolean;
  pinned: boolean;
  onTogglePin: () => void;
  onArchived: (c: Conversation) => void;
}) {
  const { selectConversation, renameConversation, archiveConversation, removeConversation } = useChatStore();
  const [draft, setDraft] = useState(conv.title ?? "");
  const [confirm, setConfirm] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const title = conv.title || "New Conversation";

  useEffect(() => {
    if (renaming) {
      setDraft(conv.title ?? "");
      inputRef.current?.focus();
      inputRef.current?.select();
    }
  }, [renaming, conv.title]);

  useEffect(() => {
    if (!confirmingDelete) setConfirm(false);
  }, [confirmingDelete]);

  const commit = async () => {
    const next = draft.trim();
    if (next && next !== (conv.title ?? "")) await renameConversation(conv.id, next);
    onRenameDone();
  };

  if (renaming) {
    return (
      <input
        ref={inputRef}
        value={draft}
        maxLength={120}
        aria-label="Conversation name"
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === "Enter") void commit();
          if (e.key === "Escape") onRenameDone();
        }}
        className="sys-focus w-full rounded-lg border border-sys-cyan/50 bg-gray-900 px-3 py-2 text-sm text-white outline-none"
      />
    );
  }

  return (
    <div className="group relative">
      <button
        type="button"
        onClick={() => void selectConversation(conv.id)}
        onDoubleClick={() => onOpenMenu(true)}
        className={`flex w-full items-center gap-2 rounded-lg py-2 pl-3 pr-9 text-left text-sm transition-colors ${
          active ? "bg-gray-800 text-white" : "text-gray-400 hover:bg-gray-800/50 hover:text-gray-200"
        }`}
      >
        {pinned ? (
          <Pin size={13} className="shrink-0 text-sys-cyan" aria-label="Pinned" />
        ) : (
          <MessageSquare size={14} className="shrink-0" aria-hidden="true" />
        )}
        <span className="truncate">{title}</span>
      </button>
      <button
        type="button"
        aria-label={`Options for ${title}`}
        aria-haspopup="menu"
        aria-expanded={menuOpen}
        onClick={() => onOpenMenu(!menuOpen)}
        className={`sys-focus absolute right-1 top-1/2 -translate-y-1/2 rounded-md p-1.5 text-gray-400 transition hover:bg-gray-700 hover:text-white ${
          menuOpen ? "opacity-100" : "opacity-0 focus:opacity-100 group-hover:opacity-100"
        }`}
      >
        <MoreHorizontal size={14} aria-hidden="true" />
      </button>

      {menuOpen && (
        <div
          role="menu"
          className="absolute right-1 top-full z-20 mt-1 w-44 overflow-hidden rounded-xl border border-sys-line bg-gray-900/95 p-1 shadow-2xl backdrop-blur-xl"
        >
          {confirm ? (
            <div className="p-2 text-xs text-gray-300">
              <p className="mb-2">Delete this chat and its messages? This cannot be undone.</p>
              <div className="flex gap-2">
                <button
                  type="button"
                  role="menuitem"
                  onClick={async () => {
                    await removeConversation(conv.id);
                    onOpenMenu(false);
                  }}
                  className="sys-focus flex-1 rounded-md bg-red-500/90 px-2 py-1.5 font-medium text-white hover:bg-red-500"
                >
                  Delete
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => setConfirm(false)}
                  className="sys-focus flex-1 rounded-md border border-sys-line px-2 py-1.5 hover:bg-gray-800"
                >
                  Keep
                </button>
              </div>
            </div>
          ) : (
            <>
              <MenuItem
                icon={<Pencil size={13} />}
                label="Rename"
                onClick={() => {
                  onOpenMenu(false);
                  window.dispatchEvent(new CustomEvent("jarvis:rename-conversation", { detail: conv.id }));
                }}
              />
              <MenuItem
                icon={archived ? <ArchiveRestore size={13} /> : <Archive size={13} />}
                label={archived ? "Restore" : "Archive"}
                onClick={async () => {
                  const ok = await archiveConversation(conv.id, !archived);
                  onOpenMenu(false);
                  if (ok && !archived) onArchived(conv);
                }}
              />
              {!archived && (
                <MenuItem
                  icon={pinned ? <PinOff size={13} /> : <Pin size={13} />}
                  label={pinned ? "Unpin" : "Pin to top"}
                  onClick={() => {
                    onTogglePin();
                    onOpenMenu(false);
                  }}
                />
              )}
              <MenuItem icon={<Trash2 size={13} />} label="Delete" danger onClick={() => setConfirm(true)} />
            </>
          )}
        </div>
      )}
    </div>
  );
}

function MenuItem({
  icon,
  label,
  onClick,
  danger,
}: {
  icon: React.ReactNode;
  label: string;
  onClick: () => void;
  danger?: boolean;
}) {
  return (
    <button
      type="button"
      role="menuitem"
      onClick={onClick}
      className={`sys-focus flex w-full items-center gap-2 rounded-md px-2.5 py-2 text-left text-sm transition-colors ${
        danger ? "text-red-300 hover:bg-red-500/10" : "text-gray-200 hover:bg-gray-800"
      }`}
    >
      <span aria-hidden="true">{icon}</span>
      {label}
    </button>
  );
}

const GROUPS = ["Today", "Yesterday", "Previous 7 days", "Older"] as const;

/** Which day-bucket a conversation belongs to, by its last activity in local time. */
function groupFor(iso: string, now: Date): (typeof GROUPS)[number] {
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const t = new Date(iso).getTime();
  if (Number.isNaN(t) || t >= start) return "Today";
  if (t >= start - 86_400_000) return "Yesterday";
  if (t >= start - 6 * 86_400_000) return "Previous 7 days";
  return "Older";
}

export function Sidebar() {
  const {
    conversations,
    archivedConversations,
    conversationsLoaded,
    activeConversationId,
    loadConversations,
    loadArchived,
    newConversation,
    archiveConversation,
  } = useChatStore();
  const pinnedChats = useUiPrefs((s) => s.pinnedChats);
  const togglePinnedChat = useUiPrefs((s) => s.togglePinnedChat);
  const hydratePrefs = useUiPrefs((s) => s.hydrate);
  const [query, setQuery] = useState("");
  const [undo, setUndo] = useState<Conversation | null>(null);
  const undoTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => hydratePrefs(), [hydratePrefs]);
  useEffect(() => () => {
    if (undoTimer.current) clearTimeout(undoTimer.current);
  }, []);

  const offerUndo = (conv: Conversation) => {
    setUndo(conv);
    if (undoTimer.current) clearTimeout(undoTimer.current);
    undoTimer.current = setTimeout(() => setUndo(null), 6000);
  };
  const [showArchive, setShowArchive] = useState(false);
  const [menu, setMenu] = useState<Menu>(null);
  const [renamingId, setRenamingId] = useState<string | null>(null);

  useEffect(() => {
    void loadConversations();
  }, [loadConversations]);

  useEffect(() => {
    if (showArchive) void loadArchived();
  }, [showArchive, loadArchived]);

  useEffect(() => {
    const onRename = (e: Event) => setRenamingId((e as CustomEvent<string>).detail);
    window.addEventListener("jarvis:rename-conversation", onRename);
    return () => window.removeEventListener("jarvis:rename-conversation", onRename);
  }, []);

  // A click anywhere else, or Escape, closes the open menu.
  useEffect(() => {
    if (!menu) return;
    const close = (e: Event) => {
      if (e instanceof KeyboardEvent && e.key !== "Escape") return;
      if (e instanceof MouseEvent && (e.target as HTMLElement).closest("[role=menu],[aria-haspopup=menu]")) return;
      setMenu(null);
    };
    document.addEventListener("mousedown", close);
    document.addEventListener("keydown", close);
    return () => {
      document.removeEventListener("mousedown", close);
      document.removeEventListener("keydown", close);
    };
  }, [menu]);

  const source = showArchive ? archivedConversations : conversations;
  const needle = query.trim().toLowerCase();
  const list = needle
    ? source.filter((c) => (c.title || "New Conversation").toLowerCase().includes(needle))
    : source;

  // Pinned chats first, then the rest by day. Archived and searched lists stay
  // flat: grouping a handful of results only adds headings to read.
  const sections: Array<{ label: string | null; items: Conversation[] }> = [];
  if (showArchive || needle) {
    sections.push({ label: null, items: list });
  } else {
    const pinned = list.filter((c) => pinnedChats.includes(c.id));
    if (pinned.length) sections.push({ label: "Pinned", items: pinned });
    const now = new Date();
    for (const g of GROUPS) {
      const items = list.filter((c) => !pinnedChats.includes(c.id) && groupFor(c.updatedAt, now) === g);
      if (items.length) sections.push({ label: g, items });
    }
  }

  return (
    // The conversation list. Navigation and sign-out belong to the app shell.
    // Fixed to the parent's viewport height, and able to shrink so its own
    // conversation list scrolls internally.
    <div className="relative flex h-full min-h-0 w-40 shrink-0 flex-col border-r border-sys-line bg-sys-deep sm:w-60">
      <div className="space-y-2 p-2 sm:p-3">
        <button
          type="button"
          onClick={() => {
            setShowArchive(false);
            setQuery("");
            newConversation();
          }}
          className="sys-focus flex w-full items-center justify-center gap-2 rounded-full border border-sys-line px-3 py-2 text-sm text-sys-text transition-colors hover:border-sys-cyan/50"
        >
          <Plus size={14} aria-hidden="true" />
          New chat
        </button>
        <label className="relative block">
          <span className="sr-only">Search conversations</span>
          <Search size={13} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-gray-500" aria-hidden="true" />
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search chats"
            className="sys-focus w-full rounded-full border border-sys-line bg-transparent py-1.5 pl-8 pr-3 text-sm text-sys-text placeholder:text-gray-500 outline-none focus:border-sys-cyan/50"
          />
        </label>
      </div>

      <div className="thin-scroll min-h-0 flex-1 overflow-y-auto p-2">
        {!showArchive && !conversationsLoaded && (
          <div aria-hidden="true" data-testid="chat-skeleton" className="space-y-2 px-1 py-1">
            {[72, 56, 84, 64, 76, 48].map((w, i) => (
              <div key={i} className="h-8 animate-pulse rounded-lg bg-white/[0.05]" style={{ width: `${w}%` }} />
            ))}
          </div>
        )}
        {(showArchive || conversationsLoaded) && list.length === 0 && (
          <p className="px-2 py-4 text-sm text-gray-500">
            {needle ? "No chats match" : showArchive ? "Nothing archived" : "No conversations yet"}
          </p>
        )}
        {sections.map((section) => (
          <div key={section.label ?? "all"} className="mb-3 last:mb-0">
            {section.label && (
              <p className="px-3 pb-1 pt-2 text-xs text-gray-500">{section.label}</p>
            )}
            <div className="space-y-1">
              {section.items.map((conv) => (
                <ConversationRow
                  key={conv.id}
                  conv={conv}
                  active={activeConversationId === conv.id}
                  archived={showArchive}
                  menuOpen={menu?.id === conv.id}
                  onOpenMenu={(open) => setMenu(open ? { id: conv.id, archived: showArchive } : null)}
                  renaming={renamingId === conv.id}
                  onRenameDone={() => setRenamingId(null)}
                  confirmingDelete={menu?.id === conv.id}
                  pinned={pinnedChats.includes(conv.id)}
                  onTogglePin={() => togglePinnedChat(conv.id)}
                  onArchived={offerUndo}
                />
              ))}
            </div>
          </div>
        ))}
      </div>

      {undo && (
        <div
          role="status"
          className="absolute inset-x-2 bottom-14 z-30 flex items-center gap-2 rounded-xl border border-sys-line bg-gray-900/95 px-3 py-2 text-xs text-gray-200 shadow-2xl backdrop-blur-xl"
        >
          <span className="min-w-0 flex-1 truncate">Archived</span>
          <button
            type="button"
            onClick={async () => {
              const c = undo;
              setUndo(null);
              await archiveConversation(c.id, false);
            }}
            className="sys-focus rounded-md px-2 py-1 font-medium text-sys-cyan hover:bg-white/[0.06]"
          >
            Undo
          </button>
        </div>
      )}

      <div className="border-t border-sys-line p-2">
        <button
          type="button"
          onClick={() => {
            setMenu(null);
            setShowArchive((v) => !v);
          }}
          aria-pressed={showArchive}
          className="sys-focus flex w-full items-center gap-2 rounded-lg px-3 py-2 text-sm text-gray-400 transition-colors hover:bg-gray-800/50 hover:text-gray-200"
        >
          <Archive size={14} aria-hidden="true" />
          {showArchive ? "Back to chats" : "Archived"}
        </button>
      </div>
    </div>
  );
}
