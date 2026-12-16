import { describe, it, expect, vi, afterEach } from "vitest";
import { ShutdownLifecycle } from "@jarvis/core";
import type { TelegramSendProvider } from "@jarvis/telegram";
import {
  formatBriefing,
  isBriefingDue,
  localClock,
  readBriefingSettings,
  startTelegramBriefingLoop,
  TelegramBriefingService,
  type BriefingGooglePort,
  type BriefingSettings,
} from "../src/services/telegram/daily-briefing.js";

const settings: BriefingSettings = { userId: "user-1", minuteOfDay: 8 * 60 + 30, timeZone: "Asia/Kolkata" };

// 08:40 IST on 2026-12-12 == 03:10Z
const AT_0840_IST = new Date("2026-12-12T03:10:00Z");

afterEach(() => vi.useRealTimers());

describe("readBriefingSettings", () => {
  it("is off unless explicitly enabled", () => {
    expect(readBriefingSettings({}).enabled).toBe(false);
    expect(readBriefingSettings({ TELEGRAM_BRIEFING_ENABLED: "1", TELEGRAM_BRIEFING_USER_ID: "u" }).enabled).toBe(false);
  });

  it("needs a user id, a valid HH:MM and a valid time zone", () => {
    const base = { TELEGRAM_BRIEFING_ENABLED: "true", TELEGRAM_BRIEFING_USER_ID: "u" };
    expect(readBriefingSettings({ ...base, TELEGRAM_BRIEFING_USER_ID: "" }).enabled).toBe(false);
    expect(readBriefingSettings({ ...base, TELEGRAM_BRIEFING_TIME: "8:5" }).enabled).toBe(false);
    expect(readBriefingSettings({ ...base, TELEGRAM_BRIEFING_TIME: "25:00" }).enabled).toBe(false);
    expect(readBriefingSettings({ ...base, TELEGRAM_BRIEFING_TZ: "Not/AZone" }).enabled).toBe(false);
  });

  it("defaults to 08:30 Asia/Kolkata", () => {
    const r = readBriefingSettings({ TELEGRAM_BRIEFING_ENABLED: "true", TELEGRAM_BRIEFING_USER_ID: "u" });
    expect(r).toEqual({ enabled: true, settings: { userId: "u", minuteOfDay: 510, timeZone: "Asia/Kolkata" } });
  });
});

describe("isBriefingDue", () => {
  it("reads the local day and minute in the configured zone", () => {
    expect(localClock(AT_0840_IST, "Asia/Kolkata")).toEqual({ day: "2026-12-12", minuteOfDay: 520 });
    // The same instant is still the previous evening in New York.
    expect(localClock(AT_0840_IST, "America/New_York").day).toBe("2026-12-11");
  });

  it("is not due before the time, due after it, and not due once sent today", () => {
    expect(isBriefingDue(new Date("2026-12-12T02:50:00Z"), settings, null)).toBe(false); // 08:20
    expect(isBriefingDue(AT_0840_IST, settings, null)).toBe(true);
    expect(isBriefingDue(AT_0840_IST, settings, "2026-12-12")).toBe(false);
    expect(isBriefingDue(AT_0840_IST, settings, "2026-12-11")).toBe(true);
  });

  it("catches up within two hours but not later", () => {
    expect(isBriefingDue(new Date("2026-12-12T04:59:00Z"), settings, null)).toBe(true); // 10:29
    expect(isBriefingDue(new Date("2026-12-12T05:00:00Z"), settings, null)).toBe(false); // 10:30
  });
});

describe("formatBriefing", () => {
  const events = [
    { id: "1", summary: "Standup", description: null, location: null, start: "2026-12-12T04:30:00Z", end: "2026-12-12T05:00:00Z", allDay: false, status: "confirmed", organizer: null, attendees: [], htmlLink: null, calendarId: "primary" },
    { id: "2", summary: "Holiday", description: null, location: null, start: "2026-12-12", end: "2026-12-13", allDay: true, status: "confirmed", organizer: null, attendees: [], htmlLink: null, calendarId: "primary" },
  ];
  const mail = (from: string, subject: string) => ({
    id: "m", threadId: "t", from, to: [], subject, snippet: "SECRET BODY", receivedAt: "", unread: true, hasAttachments: false, labels: [],
  });

  it("lists events and unread mail as plain text without bodies", () => {
    const text = formatBriefing({
      now: AT_0840_IST,
      timeZone: "Asia/Kolkata",
      events: { ok: true, value: events },
      unread: { ok: true, value: { messages: [mail('"Aryant Soni" <a@example.com>', "Message from ARYANT SONI")], estimatedTotal: 7, nextPageToken: null } },
    });
    expect(text).toContain("Good morning, Sir.");
    expect(text).toContain("10:00 am — Standup");
    expect(text).toContain("All day — Holiday");
    expect(text).toContain("7 unread");
    expect(text).toContain("Aryant Soni — Message from ARYANT SONI");
    expect(text).not.toContain("a@example.com");
    expect(text).not.toContain("SECRET BODY");
  });

  it("says plainly when a source could not be read", () => {
    const text = formatBriefing({
      now: AT_0840_IST,
      timeZone: "Asia/Kolkata",
      events: { ok: false, why: "not_connected" },
      unread: { ok: false, why: "unavailable" },
    });
    expect(text).toContain("Google is not connected in JARVIS.");
    expect(text).toContain("Could not be read right now.");
  });

  it("handles an empty day and an empty inbox", () => {
    const text = formatBriefing({
      now: AT_0840_IST,
      timeZone: "Asia/Kolkata",
      events: { ok: true, value: [] },
      unread: { ok: true, value: { messages: [], estimatedTotal: 0, nextPageToken: null } },
    });
    expect(text).toContain("Nothing scheduled today.");
    expect(text).toContain("Inbox is clear.");
  });

  it("clips very long subjects", () => {
    const text = formatBriefing({
      now: AT_0840_IST,
      timeZone: "Asia/Kolkata",
      events: { ok: true, value: [] },
      unread: { ok: true, value: { messages: [mail("x@y.com", "S".repeat(500))], estimatedTotal: 1, nextPageToken: null } },
    });
    expect(Math.max(...text.split("\n").map((l) => l.length))).toBeLessThan(160);
  });
});

function makeSender(fail = false) {
  const sent: string[] = [];
  const sender: TelegramSendProvider = {
    async sendText(text) {
      if (fail) throw new Error("Telegram rejected the request (HTTP 500): boom");
      sent.push(text);
      return { messageIds: [sent.length] };
    },
  };
  return { sender, sent };
}

describe("TelegramBriefingService", () => {
  it("reads calendar and mail read-only for the configured user and sends once", async () => {
    const calls: Array<{ action: string; userId: string; source: string }> = [];
    const google: BriefingGooglePort = {
      async executeTask(input, ctx) {
        calls.push({ action: String(input.action), userId: ctx.userId, source: ctx.source });
        const data = String(input.action).startsWith("calendar")
          ? { events: [], from: "", to: "", nextPageToken: null }
          : { messages: [], estimatedTotal: 0, nextPageToken: null };
        return { success: true, status: "ok", data: data as never };
      },
    };
    const { sender, sent } = makeSender();
    await new TelegramBriefingService({ google, sender, settings, now: () => AT_0840_IST }).sendBriefing();
    expect(sent).toHaveLength(1);
    expect(calls.map((c) => c.action).sort()).toEqual(["calendar.listUpcomingEvents", "gmail.listUnread"]);
    expect(calls.every((c) => c.userId === "user-1" && c.source === "jarvis")).toBe(true);
  });

  it("still sends, with an honest note, when Google is not connected", async () => {
    const { sender, sent } = makeSender();
    await new TelegramBriefingService({ google: null, sender, settings, now: () => AT_0840_IST }).sendBriefing();
    expect(sent[0]).toContain("Google is not connected in JARVIS.");
  });

  it("treats a thrown or failed Google read as unavailable, never as empty", async () => {
    const google: BriefingGooglePort = {
      async executeTask(input) {
        if (String(input.action).startsWith("calendar")) throw new Error("network");
        return { success: false, status: "provider_error", data: null };
      },
    };
    const { sender, sent } = makeSender();
    await new TelegramBriefingService({ google, sender, settings, now: () => AT_0840_IST }).sendBriefing();
    expect(sent[0]).not.toContain("Nothing scheduled today.");
    expect(sent[0]).not.toContain("Inbox is clear.");
    expect(sent[0]?.match(/Could not be read right now\./g)).toHaveLength(2);
  });
});

describe("startTelegramBriefingLoop", () => {
  const quiet = () => undefined;

  it("sends once per local day, even across many checks", async () => {
    const service = { sendBriefing: vi.fn().mockResolvedValue({ messageIds: [1] }) };
    const loop = startTelegramBriefingLoop({
      service, settings, lifecycle: new ShutdownLifecycle(), now: () => AT_0840_IST, checkIntervalMs: 3_600_000, log: quiet,
    });
    await loop.check();
    await loop.check();
    await loop.check();
    expect(service.sendBriefing).toHaveBeenCalledTimes(1);
    await loop.stop();
  });

  it("does nothing before the configured time", async () => {
    const service = { sendBriefing: vi.fn().mockResolvedValue({ messageIds: [1] }) };
    const loop = startTelegramBriefingLoop({
      service, settings, lifecycle: new ShutdownLifecycle(), now: () => new Date("2026-12-12T02:00:00Z"), checkIntervalMs: 3_600_000, log: quiet,
    });
    await loop.check();
    expect(service.sendBriefing).not.toHaveBeenCalled();
    await loop.stop();
  });

  it("retries after a failed send and does not mark the day as sent", async () => {
    const service = {
      sendBriefing: vi.fn().mockRejectedValueOnce(new Error("down")).mockResolvedValue({ messageIds: [1] }),
    };
    const loop = startTelegramBriefingLoop({
      service, settings, lifecycle: new ShutdownLifecycle(), now: () => AT_0840_IST, checkIntervalMs: 3_600_000, log: quiet,
    });
    await loop.check(); // the immediate first check failed
    await loop.check(); // retried
    await loop.check(); // already sent
    expect(service.sendBriefing).toHaveBeenCalledTimes(2);
    await loop.stop();
  });

  it("does not start work once draining has begun", async () => {
    const lifecycle = new ShutdownLifecycle();
    const service = { sendBriefing: vi.fn().mockResolvedValue({ messageIds: [1] }) };
    const loop = startTelegramBriefingLoop({
      service, settings, lifecycle, now: () => new Date("2026-12-12T02:00:00Z"), checkIntervalMs: 3_600_000, log: quiet,
    });
    lifecycle.beginDraining("test");
    await loop.check();
    expect(service.sendBriefing).not.toHaveBeenCalled();
    await loop.stop();
  });
});
