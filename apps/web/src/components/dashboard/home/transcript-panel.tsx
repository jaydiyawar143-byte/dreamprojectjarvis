"use client";

// The conversation, on the right of the home view. The Orb stays where it is:
// a reply is read here, not in the space the Orb occupies.

import { motion, useReducedMotion } from "framer-motion";
import { ExternalLink, SquarePen } from "lucide-react";
import { useRouter } from "next/navigation";
import { useChatStore } from "@/lib/chat-store";
import { MessageList } from "@/components/message-list";

export function TranscriptPanel() {
  const router = useRouter();
  const reduced = useReducedMotion();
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
    <motion.aside
      data-testid="home-transcript"
      aria-label="Conversation transcript"
      initial={reduced ? false : { opacity: 0, x: 28 }}
      animate={{ opacity: 1, x: 0 }}
      transition={{ duration: 0.4, ease: [0.22, 1, 0.36, 1] }}
      className="hidden w-[360px] shrink-0 flex-col border-l border-sys-line bg-sys-deep/80 backdrop-blur-xl lg:flex xl:w-[420px]"
    >
      <header className="flex h-12 shrink-0 items-center gap-1 border-b border-sys-line px-4">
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
      </header>
      <MessageList
        messages={messages}
        loading={loading}
        sending={sending}
        onRetry={retry}
        activeConversationId={activeConversationId}
      />
    </motion.aside>
  );
}
