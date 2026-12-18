"use client";

import { useEffect } from "react";
import { useChatStore } from "@/lib/chat-store";
import { MessageSquare, Plus } from "lucide-react";

export function Sidebar() {
  const { conversations, activeConversationId, loadConversations, selectConversation, newConversation } =
    useChatStore();

  useEffect(() => {
    loadConversations();
  }, [loadConversations]);

  return (
    // The conversation list. Navigation and sign-out belong to the app shell.
    // Fixed to the parent's viewport height, and able to shrink so its own
    // conversation list scrolls internally.
    <div className="flex h-full min-h-0 w-40 shrink-0 flex-col border-r border-sys-line bg-sys-deep sm:w-60">
      <div className="p-2 sm:p-3">
        <button
          type="button"
          onClick={newConversation}
          className="sys-focus flex w-full items-center justify-center gap-2 rounded-full border border-sys-line px-3 py-2 text-sm text-sys-text transition-colors hover:border-sys-cyan/50"
        >
          <Plus size={14} aria-hidden="true" />
          New chat
        </button>
      </div>

      <div className="min-h-0 flex-1 space-y-1 overflow-y-auto p-2">
        {conversations.length === 0 && (
          <p className="text-gray-500 text-sm px-2 py-4">No conversations yet</p>
        )}
        {conversations.map((conv) => (
          <button
            key={conv.id}
            onClick={() => selectConversation(conv.id)}
            className={`w-full text-left px-3 py-2 rounded-lg text-sm transition-colors flex items-center gap-2 ${
              activeConversationId === conv.id
                ? "bg-gray-800 text-white"
                : "text-gray-400 hover:bg-gray-800/50 hover:text-gray-200"
            }`}
          >
            <MessageSquare size={14} className="shrink-0" />
            <span className="truncate">{conv.title || "New Conversation"}</span>
          </button>
        ))}
      </div>

    </div>
  );
}
