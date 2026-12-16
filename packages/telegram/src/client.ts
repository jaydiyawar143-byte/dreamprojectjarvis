import { buildBaseUrl, redactToken, type TelegramConfig } from "./config.js";

// ---------------------------------------------------------------------------
// Telegram Bot API transport
// ---------------------------------------------------------------------------
// The token lives in the URL path, so this module is the one place that builds
// it and the one place that scrubs it from anything that leaves. A send is a
// non-idempotent external side effect: an abort AFTER transmission is
// ambiguous (the message may have gone out), and the error says so.
// ---------------------------------------------------------------------------

export class TelegramRequestError extends Error {
  override readonly name = "TelegramRequestError";
  /** HTTP status, or 0 when none was received. */
  readonly status: number;
  /** True only for a transmitted request that was cut off: it may have been delivered. */
  readonly deliveryUncertain: boolean;

  constructor(message: string, status: number, deliveryUncertain = false) {
    super(message);
    this.status = status;
    this.deliveryUncertain = deliveryUncertain;
  }
}

export interface TelegramHttpResponse {
  status: number;
  body: unknown;
}

export interface TelegramHttpClient {
  call(
    method: string,
    body: Record<string, unknown>,
    options?: { signal?: AbortSignal }
  ): Promise<TelegramHttpResponse>;
}

export function createTelegramHttpClient(config: TelegramConfig): TelegramHttpClient {
  const baseUrl = buildBaseUrl(config);

  return {
    async call(method, body, options) {
      if (!/^[A-Za-z]+$/.test(method)) {
        throw new TelegramRequestError("Invalid Telegram method name", 0);
      }
      const url = `${baseUrl}/bot${config.botToken}/${method}`;

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), config.timeoutMs);
      const signal =
        options?.signal !== undefined
          ? AbortSignal.any([controller.signal, options.signal])
          : controller.signal;

      let transmitted = false;
      try {
        transmitted = true;
        const response = await fetch(url, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
          signal,
        });
        const text = await response.text();
        let parsed: unknown;
        try {
          parsed = JSON.parse(text);
        } catch {
          parsed = text;
        }
        return { status: response.status, body: parsed };
      } catch (err) {
        if (signal.aborted || (err instanceof Error && err.name === "AbortError")) {
          throw new TelegramRequestError(
            transmitted
              ? "Telegram request aborted in flight; delivery outcome uncertain"
              : "Telegram request aborted before transmission",
            0,
            transmitted
          );
        }
        // A fetch failure message can embed the URL, and the URL holds the token.
        const raw = err instanceof Error ? err.message : "request failed";
        throw new TelegramRequestError(
          `Telegram request failed: ${redactToken(raw, config.botToken)}`,
          0
        );
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

/** Telegram wraps every answer as `{ ok: boolean, result?, description? }`. */
export function isOk(resp: TelegramHttpResponse): boolean {
  return (
    resp.status >= 200 &&
    resp.status < 300 &&
    typeof resp.body === "object" &&
    resp.body !== null &&
    (resp.body as { ok?: unknown }).ok === true
  );
}

/** A short, fixed-vocabulary description of a failed answer. Never the raw body. */
export function describeFailure(resp: TelegramHttpResponse, token: string): string {
  const description =
    typeof resp.body === "object" && resp.body !== null
      ? (resp.body as { description?: unknown }).description
      : undefined;
  const text = typeof description === "string" ? description.slice(0, 200) : "no description";
  return redactToken(`Telegram rejected the request (HTTP ${resp.status}): ${text}`, token);
}
