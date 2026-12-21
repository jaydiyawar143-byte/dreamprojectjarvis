export {
  createTelegramConfig,
  isTelegramConfigured,
  buildBaseUrl,
  redactToken,
  TELEGRAM_API_HOST,
  TELEGRAM_MAX_TEXT_LENGTH,
  type TelegramConfig,
  type TelegramConfigInput,
} from "./config.js";

export {
  createTelegramHttpClient,
  isOk,
  describeFailure,
  TelegramRequestError,
  type TelegramHttpClient,
  type TelegramHttpResponse,
} from "./client.js";

export {
  TelegramProvider,
  createTelegramProvider,
  splitText,
  type TelegramSendProvider,
  type TelegramSendResult,
} from "./provider.js";

export { parseUpdate, type ParsedUpdate, type IgnoreReason } from "./update-parser.js";

export { checkTelegramBot, type TelegramCheckResult } from "./connection-check.js";
