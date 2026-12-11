import { z } from "zod";

// ---------------------------------------------------------------------------
// Telegram Bot API configuration
// ---------------------------------------------------------------------------
// Two secrets-ish values, both from the server environment, never a request:
//
//   botToken       — authenticates US to Telegram. A secret. It appears in the
//                    Bot API URL path (Telegram's design), so every error and
//                    log line in this package is passed through `redactToken`.
//   allowedChatId  — the ONE private chat JARVIS may talk to. Everything else
//                    is refused. This is the whole authorization model of the
//                    channel: the bot is public on Telegram (anyone can find
//                    and message it), so the chat id, not the bot's
//                    obscurity, is what keeps strangers out.
// ---------------------------------------------------------------------------

export const TELEGRAM_API_HOST = "api.telegram.org";

/** Telegram rejects longer text bodies; longer text is split, never cut. */
export const TELEGRAM_MAX_TEXT_LENGTH = 4096;

/** `<bot id>:<secret>` as BotFather issues it. Shape check only. */
const BOT_TOKEN_SHAPE = /^\d{5,}:[A-Za-z0-9_-]{30,}$/;

/** Private-chat ids are positive integers. Groups and channels are negative. */
const PRIVATE_CHAT_ID_SHAPE = /^\d{1,15}$/;

const telegramConfigSchema = z.object({
  botToken: z
    .string()
    .regex(BOT_TOKEN_SHAPE, "TELEGRAM_BOT_TOKEN does not look like a BotFather token"),
  allowedChatId: z
    .string()
    .regex(
      PRIVATE_CHAT_ID_SHAPE,
      "TELEGRAM_ALLOWED_CHAT_ID must be a positive numeric private chat id"
    ),
  baseUrl: z.string().url().optional(),
  timeoutMs: z.coerce.number().positive().default(15000),
});

export type TelegramConfig = z.infer<typeof telegramConfigSchema>;

export interface TelegramConfigInput {
  botToken?: string;
  allowedChatId?: string;
  baseUrl?: string;
  timeoutMs?: number;
}

export function createTelegramConfig(input: TelegramConfigInput = {}): TelegramConfig {
  const raw = {
    botToken: input.botToken ?? process.env.TELEGRAM_BOT_TOKEN,
    allowedChatId: input.allowedChatId ?? process.env.TELEGRAM_ALLOWED_CHAT_ID,
    baseUrl: input.baseUrl,
    timeoutMs: input.timeoutMs,
  };
  const result = telegramConfigSchema.safeParse(raw);
  if (!result.success) {
    const errors = result.error.flatten().fieldErrors;
    // Field NAMES and fixed sentences only. The input value is never echoed.
    const messages = Object.entries(errors)
      .map(([k, v]) => `${k}: ${v?.join(", ")}`)
      .join("; ");
    throw new Error(`Telegram configuration error: ${messages}`);
  }
  return result.data;
}

/** True when both variables are present. Says nothing about validity. */
export function isTelegramConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_ALLOWED_CHAT_ID);
}

export function buildBaseUrl(config: TelegramConfig): string {
  if (config.baseUrl) return config.baseUrl.replace(/\/+$/, "");
  return `https://${TELEGRAM_API_HOST}`;
}

/** Removes every occurrence of the bot token from a string. */
export function redactToken(text: string, token: string): string {
  if (!token) return text;
  return text.split(token).join("[redacted]");
}
