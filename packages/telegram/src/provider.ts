import {
  createTelegramHttpClient,
  describeFailure,
  isOk,
  TelegramRequestError,
  type TelegramHttpClient,
} from "./client.js";
import { TELEGRAM_MAX_TEXT_LENGTH, type TelegramConfig } from "./config.js";

// ---------------------------------------------------------------------------
// TelegramProvider — the ONLY boundary to the Bot API.
//
// There is no `chatId` parameter anywhere in this class. Every message goes to
// `config.allowedChatId`, so no caller (a tool, a job, a future model-driven
// path) can address another chat — the allowlist is structural, not a check
// someone can forget to call.
//
// Text is sent as PLAIN TEXT (no parse_mode). Email subjects and calendar
// titles come from third parties; Markdown/HTML parsing would let them format
// or break the message, and a parse error would silently drop the briefing.
// Link previews are off for the same untrusted-text reason.
//
// This class decides nothing about WHETHER a send is allowed. Approval for
// anything model-initiated happens in the tool layer, as for WhatsApp.
// ---------------------------------------------------------------------------

export interface TelegramSendResult {
  messageIds: number[];
}

export interface TelegramSendProvider {
  sendText(text: string, options?: { signal?: AbortSignal }): Promise<TelegramSendResult>;
}

/** Splits at paragraph, then line, then hard boundaries so no chunk exceeds `max`. */
export function splitText(text: string, max: number = TELEGRAM_MAX_TEXT_LENGTH): string[] {
  const chunks: string[] = [];
  let rest = text.trim();
  while (rest.length > max) {
    const window = rest.slice(0, max);
    let cut = window.lastIndexOf("\n\n");
    if (cut < max / 2) cut = window.lastIndexOf("\n");
    if (cut < max / 2) cut = max;
    chunks.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest.length > 0) chunks.push(rest);
  return chunks;
}

export class TelegramProvider implements TelegramSendProvider {
  private readonly http: TelegramHttpClient;

  constructor(
    private readonly config: TelegramConfig,
    httpClient?: TelegramHttpClient
  ) {
    this.http = httpClient ?? createTelegramHttpClient(config);
  }

  async sendText(
    text: string,
    options?: { signal?: AbortSignal }
  ): Promise<TelegramSendResult> {
    if (typeof text !== "string" || text.trim().length === 0) {
      throw new TelegramRequestError("Telegram message text cannot be empty", 0);
    }

    const messageIds: number[] = [];
    for (const chunk of splitText(text)) {
      const response = await this.http.call(
        "sendMessage",
        {
          chat_id: this.config.allowedChatId,
          text: chunk,
          disable_web_page_preview: true,
        },
        options
      );
      if (!isOk(response)) {
        throw new TelegramRequestError(
          describeFailure(response, this.config.botToken),
          response.status
        );
      }
      const id = (response.body as { result?: { message_id?: unknown } }).result?.message_id;
      if (typeof id !== "number") {
        // Accepted but unrecorded: say so rather than invent an id.
        throw new TelegramRequestError(
          "Telegram accepted the message but returned no message id",
          response.status
        );
      }
      messageIds.push(id);
    }
    return { messageIds };
  }
}

export function createTelegramProvider(
  config: TelegramConfig,
  httpClient?: TelegramHttpClient
): TelegramProvider {
  return new TelegramProvider(config, httpClient);
}
