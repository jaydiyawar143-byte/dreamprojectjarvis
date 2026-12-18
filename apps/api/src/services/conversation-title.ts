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

/** The slice of an AI provider a title needs. Narrow so tests need no provider. */
export interface TitleModel {
  complete(request: {
    messages: Array<{ role: "system" | "user"; content: string }>;
    temperature?: number;
    maxTokens?: number;
    signal?: AbortSignal;
  }): Promise<{ message: { content: string | null } }>;
}

const TITLE_PROMPT =
  "You name chat conversations. Read the first exchange and write a short title for what the chat is ABOUT: " +
  "3 to 6 words, the topic or the task, not a copy of the user's words. Use the same language and script the user wrote in " +
  "(Hinglish stays Hinglish). No quotes, no trailing punctuation, no emoji. Reply with the title only.";

/** Keeps what the model returned only if it looks like a title. */
export function cleanModelTitle(raw: string | null | undefined): string | null {
  if (!raw) return null;
  let text = raw.split("\n")[0]!.replace(/^(title|naam)\s*[:\-]\s*/i, "");
  text = text.replace(/^["'“”‘’`*#\s]+|["'“”‘’`*.!?\s]+$/g, "").replace(/\s+/g, " ").trim();
  if (text.length < 3) return null;
  if (text.length > 60) text = `${text.slice(0, 59).trimEnd()}…`;
  return text;
}

/**
 * A title from what the chat turned out to be about. Null when the model is
 * unavailable, slow or returns nothing usable — the caller keeps its fallback.
 */
export async function generateConversationTitle(
  model: TitleModel,
  exchange: { user: string; assistant: string },
  timeoutMs = 8000
): Promise<string | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await model.complete({
      messages: [
        { role: "system", content: TITLE_PROMPT },
        {
          role: "user",
          content: `User: ${exchange.user.slice(0, 600)}\n\nAssistant: ${exchange.assistant.slice(0, 600)}`,
        },
      ],
      temperature: 0.3,
      maxTokens: 24,
      signal: controller.signal,
    });
    return cleanModelTitle(res.message.content);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}
