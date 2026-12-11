// ---------------------------------------------------------------------------
// Inbound update parsing — the authorization boundary for future inbound use.
//
// Not wired to anything in this change: the API only SENDS. It exists, and is
// tested, so that when inbound is added (long-polling locally, a webhook once
// hosted) the one rule is already written: an update is accepted only when it
// is a text message in the allowed PRIVATE chat, from the allowed user. Every
// other shape — a group, a channel, a forwarded-from-stranger edit, a callback
// from another chat — is ignored with a reason and never reaches a model.
// ---------------------------------------------------------------------------

export type IgnoreReason =
  | "not_a_message"
  | "not_text"
  | "not_private_chat"
  | "wrong_chat"
  | "wrong_sender"
  | "from_bot";

export type ParsedUpdate =
  | { accepted: true; updateId: number; messageId: number; chatId: string; text: string }
  | { accepted: false; reason: IgnoreReason };

interface RawMessage {
  message_id?: unknown;
  text?: unknown;
  from?: { id?: unknown; is_bot?: unknown };
  chat?: { id?: unknown; type?: unknown };
}

export function parseUpdate(update: unknown, allowedChatId: string): ParsedUpdate {
  if (typeof update !== "object" || update === null) {
    return { accepted: false, reason: "not_a_message" };
  }
  const u = update as { update_id?: unknown; message?: RawMessage };
  // Only brand-new messages. Edited messages, channel posts and callbacks are
  // different keys and are ignored on purpose.
  const m = u.message;
  if (typeof u.update_id !== "number" || typeof m !== "object" || m === null) {
    return { accepted: false, reason: "not_a_message" };
  }
  if (typeof m.text !== "string" || m.text.trim().length === 0 || typeof m.message_id !== "number") {
    return { accepted: false, reason: "not_text" };
  }
  if (m.chat?.type !== "private") return { accepted: false, reason: "not_private_chat" };
  if (m.from?.is_bot === true) return { accepted: false, reason: "from_bot" };
  if (String(m.chat.id) !== allowedChatId) return { accepted: false, reason: "wrong_chat" };
  if (String(m.from?.id) !== allowedChatId) return { accepted: false, reason: "wrong_sender" };

  return {
    accepted: true,
    updateId: u.update_id,
    messageId: m.message_id,
    chatId: allowedChatId,
    text: m.text,
  };
}
