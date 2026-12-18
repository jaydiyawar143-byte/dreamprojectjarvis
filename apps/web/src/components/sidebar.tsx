"use client";

import { useEffect, useRef, useState } from "react";
import { Archive, ArchiveRestore, MessageSquare, MoreHorizontal, Pencil, Plus, Trash2 } from "lucide-react";
import { useChatStore } from "@/lib/chat-store";
import type { Conversation } from "@/lib/api";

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
}: {
  conv: Conversation;
  active: boolean;
  archived: boolean;
  onOpenMenu: (open: boolean) => void;
  menuOpen: boolean;
  renaming: boolean;
  onRenameDone: () => void;
  confirmingDelete: boolean;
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
        <MessageSquare size={14} className="shrink-0" aria-hidden="true" />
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
                  await archiveConversation(conv.id, !archived);
                  onOpenMenu(false);
                }}
              />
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

export function Sidebar() {
  const { conversations, archivedConversations, activeConversationId, loadConversations, loadArchived, newConversation } =
    useChatStore();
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

  const list = showArchive ? archivedConversations : conversations;

  return (
    // The conversation list. Navigation and sign-out belong to the app shell.
    // Fixed to the parent's viewport height, and able to shrink so its own
    // conversation list scrolls internally.
    <div className="flex h-full min-h-0 w-40 shrink-0 flex-col border-r border-sys-line bg-sys-deep sm:w-60">
      <div className="p-2 sm:p-3">
        <button
          type="button"
          onClick={() => {
            setShowArchive(false);
            newConversation();
          }}
          className="sys-focus flex w-full items-center justify-center gap-2 rounded-full border border-sys-line px-3 py-2 text-sm text-sys-text transition-colors hover:border-sys-cyan/50"
        >
          <Plus size={14} aria-hidden="true" />
          New chat
        </button>
      </div>

      <div className="min-h-0 flex-1 space-y-1 overflow-y-auto p-2">
        {list.length === 0 && (
          <p className="px-2 py-4 text-sm text-gray-500">
            {showArchive ? "Nothing archived" : "No conversations yet"}
          </p>
        )}
        {list.map((conv) => (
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
          />
        ))}
      </div>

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
