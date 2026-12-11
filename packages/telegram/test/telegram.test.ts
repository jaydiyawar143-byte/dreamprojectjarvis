import { describe, it, expect } from "vitest";
import { createTelegramConfig, isTelegramConfigured, redactToken } from "../src/config.js";
import { TelegramProvider, splitText } from "../src/provider.js";
import { TelegramRequestError, type TelegramHttpClient } from "../src/client.js";
import { parseUpdate } from "../src/update-parser.js";

// A syntactically valid but fake token (not a real bot).
const TOKEN = "123456789:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const CHAT = "1700282162";
const config = createTelegramConfig({ botToken: TOKEN, allowedChatId: CHAT });

function makeHttp(status: number, body: unknown) {
  const calls: Array<{ method: string; body: Record<string, unknown> }> = [];
  const http: TelegramHttpClient = {
    async call(method, reqBody) {
      calls.push({ method, body: reqBody });
      return { status, body };
    },
  };
  return { http, calls };
}

describe("config", () => {
  it("accepts a well-formed token and private chat id", () => {
    expect(config.allowedChatId).toBe(CHAT);
  });

  it("rejects a malformed token without echoing it", () => {
    let message = "";
    try {
      createTelegramConfig({ botToken: "not-a-real-token-value", allowedChatId: CHAT });
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toContain("botToken");
    expect(message).not.toContain("not-a-real-token-value");
  });

  it("rejects a group (negative) chat id", () => {
    expect(() => createTelegramConfig({ botToken: TOKEN, allowedChatId: "-1001234567890" })).toThrow();
  });

  it("is configured only when both variables exist", () => {
    expect(isTelegramConfigured({ TELEGRAM_BOT_TOKEN: TOKEN })).toBe(false);
    expect(isTelegramConfigured({ TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_ALLOWED_CHAT_ID: CHAT })).toBe(true);
  });

  it("redacts every occurrence of the token", () => {
    expect(redactToken(`a ${TOKEN} b ${TOKEN}`, TOKEN)).toBe("a [redacted] b [redacted]");
  });
});

describe("splitText", () => {
  it("leaves short text alone", () => {
    expect(splitText("hello")).toEqual(["hello"]);
  });

  it("never produces a chunk over the limit and loses no text", () => {
    const para = "x".repeat(1500);
    const text = [para, para, para, para].join("\n\n");
    const chunks = splitText(text, 4096);
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) expect(c.length).toBeLessThanOrEqual(4096);
    expect(chunks.join("").replace(/\s/g, "")).toBe(text.replace(/\s/g, ""));
  });

  it("hard-splits text with no break points", () => {
    const chunks = splitText("y".repeat(9000), 4096);
    expect(chunks.map((c) => c.length)).toEqual([4096, 4096, 808]);
  });
});

describe("TelegramProvider.sendText", () => {
  it("sends only to the configured chat, as plain text", async () => {
    const { http, calls } = makeHttp(200, { ok: true, result: { message_id: 42 } });
    const result = await new TelegramProvider(config, http).sendText("Good morning");
    expect(result.messageIds).toEqual([42]);
    expect(calls[0]?.method).toBe("sendMessage");
    expect(calls[0]?.body.chat_id).toBe(CHAT);
    expect(calls[0]?.body).not.toHaveProperty("parse_mode");
    expect(calls[0]?.body.disable_web_page_preview).toBe(true);
  });

  it("sends a long message as several ordered parts", async () => {
    const { http, calls } = makeHttp(200, { ok: true, result: { message_id: 1 } });
    await new TelegramProvider(config, http).sendText("z".repeat(5000));
    expect(calls).toHaveLength(2);
  });

  it("refuses empty text before calling Telegram", async () => {
    const { http, calls } = makeHttp(200, { ok: true, result: { message_id: 1 } });
    await expect(new TelegramProvider(config, http).sendText("   ")).rejects.toBeInstanceOf(TelegramRequestError);
    expect(calls).toHaveLength(0);
  });

  it("surfaces a rejection with a description but no token", async () => {
    const { http } = makeHttp(401, { ok: false, description: `Unauthorized ${TOKEN}` });
    const err = await new TelegramProvider(config, http).sendText("hi").catch((e) => e as Error);
    expect(err).toBeInstanceOf(TelegramRequestError);
    expect(err.message).toContain("401");
    expect(err.message).not.toContain(TOKEN);
  });

  it("treats ok:true without a message id as a failure", async () => {
    const { http } = makeHttp(200, { ok: true, result: {} });
    await expect(new TelegramProvider(config, http).sendText("hi")).rejects.toThrow(/no message id/);
  });
});

describe("parseUpdate (inbound authorization)", () => {
  const good = {
    update_id: 10,
    message: {
      message_id: 5,
      text: "mail check karo",
      from: { id: 1700282162, is_bot: false },
      chat: { id: 1700282162, type: "private" },
    },
  };

  it("accepts a text message from the allowed private chat", () => {
    expect(parseUpdate(good, CHAT)).toEqual({
      accepted: true,
      updateId: 10,
      messageId: 5,
      chatId: CHAT,
      text: "mail check karo",
    });
  });

  it("ignores a stranger's private chat", () => {
    const u = { ...good, message: { ...good.message, from: { id: 99, is_bot: false }, chat: { id: 99, type: "private" } } };
    expect(parseUpdate(u, CHAT)).toEqual({ accepted: false, reason: "wrong_chat" });
  });

  it("ignores a group even if the allowed user wrote in it", () => {
    const u = { ...good, message: { ...good.message, chat: { id: -100123, type: "supergroup" } } };
    expect(parseUpdate(u, CHAT)).toEqual({ accepted: false, reason: "not_private_chat" });
  });

  it("ignores a message whose sender differs from the chat", () => {
    const u = { ...good, message: { ...good.message, from: { id: 5, is_bot: false } } };
    expect(parseUpdate(u, CHAT)).toEqual({ accepted: false, reason: "wrong_sender" });
  });

  it("ignores bots, non-text, edits and junk", () => {
    expect(parseUpdate({ ...good, message: { ...good.message, from: { id: 1700282162, is_bot: true } } }, CHAT))
      .toEqual({ accepted: false, reason: "from_bot" });
    expect(parseUpdate({ ...good, message: { ...good.message, text: undefined } }, CHAT))
      .toEqual({ accepted: false, reason: "not_text" });
    expect(parseUpdate({ update_id: 1, edited_message: good.message }, CHAT))
      .toEqual({ accepted: false, reason: "not_a_message" });
    expect(parseUpdate(null, CHAT)).toEqual({ accepted: false, reason: "not_a_message" });
    expect(parseUpdate("x", CHAT)).toEqual({ accepted: false, reason: "not_a_message" });
  });
});
