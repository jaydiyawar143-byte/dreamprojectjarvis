// ---------------------------------------------------------------------------
// Telegram connection check, for the Integration Control Center.
//
// One read: the Bot API's `getMe`. It sends no message to anyone. It goes
// through the package's own transport, which is the one place the token is put
// into a URL and scrubbed from anything that leaves.
// ---------------------------------------------------------------------------

import { createTelegramHttpClient, isOk, TelegramRequestError, type TelegramHttpClient } from "./client.js";
import type { TelegramConfig } from "./config.js";

export type TelegramCheckResult =
  | { ok: true; username: string | null }
  | { ok: false; reason: "UNAUTHORIZED" | "HTTP_ERROR" | "UNREACHABLE"; httpStatus?: number };

export async function checkTelegramBot(
  config: TelegramConfig,
  client: TelegramHttpClient = createTelegramHttpClient(config)
): Promise<TelegramCheckResult> {
  try {
    const resp = await client.call("getMe", {});
    if (isOk(resp)) {
      const result = (resp.body as { result?: { username?: unknown } }).result;
      return { ok: true, username: typeof result?.username === "string" ? result.username.slice(0, 64) : null };
    }
    if (resp.status === 401 || resp.status === 404) return { ok: false, reason: "UNAUTHORIZED", httpStatus: resp.status };
    return { ok: false, reason: "HTTP_ERROR", httpStatus: resp.status };
  } catch (error) {
    return { ok: false, reason: "UNREACHABLE", ...(error instanceof TelegramRequestError && error.status ? { httpStatus: error.status } : {}) };
  }
}
