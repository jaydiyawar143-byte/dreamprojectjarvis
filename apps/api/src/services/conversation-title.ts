// A short name for a new conversation, taken from what the user first asked.
// Deterministic and free: no model call, nothing that can fail or cost.

const FILLER = /^(hey|hi|hello|hii|please|pls|plz|can you|could you|jarvis|bhai|bro|ok|okay|so)[\s,!.:-]+/i;
const MAX_LENGTH = 48;

/** `null` when there is nothing worth naming it after. */
export function titleFromMessage(message: string): string | null {
  let text = message.replace(/\s+/g, " ").trim();
  for (let i = 0; i < 3; i++) {
    const next = text.replace(FILLER, "");
    if (next === text) break;
    text = next;
  }
  // First sentence only, without its closing mark.
  text = text.split(/(?<=[.!?\u0964])\s/)[0]?.replace(/[.!?\u0964]+$/, "").trim() ?? "";
  if (text.length < 3) return null;
  if (text.length > MAX_LENGTH) {
    const cut = text.slice(0, MAX_LENGTH);
    const space = cut.lastIndexOf(" ");
    text = `${(space > 20 ? cut.slice(0, space) : cut).trimEnd()}…`;
  }
  return text.charAt(0).toUpperCase() + text.slice(1);
}
