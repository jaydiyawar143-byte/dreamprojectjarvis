"use client";

// The conversation, under the readings in the right rail. The Orb stays where
// it is and the one place to type stays beneath it: this is for reading.

import { ExternalLink, SquarePen, X } from "lucide-react";
import { useRouter } from "next/navigation";
import { useChatStore } from "@/lib/chat-store";
import { MessageList } from "@/components/message-list";

export function TranscriptPanel({ onClose }: { onClose?: () => void }) {
  const router = useRouter();
  const messages = useChatStore((s) => s.messages);
  const loading = useChatStore((s) => s.loading);
  const sending = useChatStore((s) => s.sending);
  const activeConversationId = useChatStore((s) => s.activeConversationId);
  const title = useChatStore(
    (s) => s.conversations.find((c) => c.id === s.activeConversationId)?.title
  );
  const newConversation = useChatStore((s) => s.newConversation);
  const retry = useChatStore((s) => s.retryMessage);

  return (
    <section
      data-testid="home-transcript"
      aria-label="Conversation transcript"
      className="flex min-h-0 flex-1 flex-col border-t border-sys-line"
    >
      <header className="flex h-11 shrink-0 items-center gap-1 border-b border-sys-line/60 px-5">
        <h2 className="min-w-0 flex-1 truncate font-display text-sm font-medium text-sys-text">
          {title || "Conversation"}
        </h2>
        <button
          type="button"
          onClick={newConversation}
          aria-label="Start a new conversation"
          title="New conversation"
          className="sys-focus rounded-md p-1.5 text-sys-dim transition-colors hover:bg-white/[0.06] hover:text-white"
        >
          <SquarePen size={15} aria-hidden="true" />
        </button>
        <button
          type="button"
          onClick={() => router.push("/chat")}
          aria-label="Open in chat"
          title="Open in chat"
          className="sys-focus rounded-md p-1.5 text-sys-dim transition-colors hover:bg-white/[0.06] hover:text-white"
        >
          <ExternalLink size={15} aria-hidden="true" />
        </button>
        {onClose && (
          <button
            type="button"
            onClick={onClose}
            aria-label="Hide conversation"
            title="Hide (the chat is kept)"
            data-testid="transcript-close"
            className="sys-focus rounded-md p-1.5 text-sys-dim transition-colors hover:bg-white/[0.06] hover:text-white"
          >
            <X size={15} aria-hidden="true" />
          </button>
        )}
      </header>
      <MessageList
        messages={messages}
        loading={loading}
        sending={sending}
        onRetry={retry}
        activeConversationId={activeConversationId}
        compact
      />
    </section>
  );
}
