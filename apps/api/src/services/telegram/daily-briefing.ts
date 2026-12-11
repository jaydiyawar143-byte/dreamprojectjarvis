// ---------------------------------------------------------------------------
// Telegram daily briefing — JARVIS tells the operator what today looks like.
//
// WHAT THIS IS. A read-only job: it reads today's calendar and the unread mail
// through the SAME `GoogleWorkspaceTaskService` the dashboard and the JARVIS
// tools use (so its permission checks, rate limits and audit rows apply), and
// sends one plain-text message to the one allowed Telegram chat.
//
// WHAT IT IS NOT. It changes nothing in Google, accepts nothing from Telegram,
// and gives Telegram no way to start work. Inbound messages are a separate,
// later change (see docs/TELEGRAM.md).
//
// WORKS LOCALLY. Telegram is only called outbound over HTTPS, so no public URL,
// tunnel or webhook is needed while JARVIS runs on the operator's own machine.
//
// ONE SEND PER LOCAL DAY. `lastSentDay` is held in memory. A restart inside the
// send window after a successful send can therefore send once more; a
// restart never sends twice per boot. That trade (a rare duplicate over a
// missed briefing, and no new table) is deliberate for V1.
// ---------------------------------------------------------------------------

import { randomUUID } from "node:crypto";
import type {
  CalendarListResult,
  GmailListResult,
  ShutdownLifecycle,
} from "@jarvis/core";
import type { TelegramSendProvider } from "@jarvis/telegram";
import type {
  GoogleTaskContext,
  GoogleTaskInput,
} from "../google/workspace-service.js";

export type BriefingLog = (
  level: "info" | "warn",
  event: string,
  meta?: Record<string, unknown>
) => void;

export interface BriefingGooglePort {
  executeTask<T = unknown>(
    input: GoogleTaskInput,
    context: GoogleTaskContext
  ): Promise<{ success: boolean; data: T | null; status: string }>;
}

// ----------------------------------------------------------------------------
// Settings
// ----------------------------------------------------------------------------

export interface BriefingSettings {
  userId: string;
  /** Local time of day as minutes after midnight. */
  minuteOfDay: number;
  timeZone: string;
}

export type BriefingSettingsResult =
  | { enabled: false; reason: string }
  | { enabled: true; settings: BriefingSettings };

const DEFAULT_TIME = "08:30";
const DEFAULT_TZ = "Asia/Kolkata";

/** Off unless TELEGRAM_BRIEFING_ENABLED is exactly "true". Never throws. */
export function readBriefingSettings(env: NodeJS.ProcessEnv = process.env): BriefingSettingsResult {
  if (env.TELEGRAM_BRIEFING_ENABLED !== "true") {
    return { enabled: false, reason: "TELEGRAM_BRIEFING_ENABLED is not \"true\"" };
  }
  const userId = env.TELEGRAM_BRIEFING_USER_ID?.trim();
  if (!userId) {
    return { enabled: false, reason: "TELEGRAM_BRIEFING_USER_ID is not set" };
  }
  const time = (env.TELEGRAM_BRIEFING_TIME ?? DEFAULT_TIME).trim();
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(time);
  if (!m) {
    return { enabled: false, reason: "TELEGRAM_BRIEFING_TIME must be HH:MM (24-hour)" };
  }
  const timeZone = (env.TELEGRAM_BRIEFING_TZ ?? DEFAULT_TZ).trim();
  try {
    new Intl.DateTimeFormat("en-US", { timeZone }).format(new Date());
  } catch {
    return { enabled: false, reason: "TELEGRAM_BRIEFING_TZ is not a valid time zone" };
  }
  return {
    enabled: true,
    settings: { userId, minuteOfDay: Number(m[1]) * 60 + Number(m[2]), timeZone },
  };
}

// ----------------------------------------------------------------------------
// Time
// ----------------------------------------------------------------------------

/** Local calendar day (YYYY-MM-DD) and minute-of-day in a time zone. */
export function localClock(now: Date, timeZone: string): { day: string; minuteOfDay: number } {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(now);
  const get = (t: string): string => parts.find((p) => p.type === t)?.value ?? "00";
  return {
    day: `${get("year")}-${get("month")}-${get("day")}`,
    minuteOfDay: Number(get("hour")) * 60 + Number(get("minute")),
  };
}

/** A missed time is still sent, but only within this window after it. */
export const BRIEFING_CATCH_UP_MINUTES = 120;

export function isBriefingDue(
  now: Date,
  settings: Pick<BriefingSettings, "minuteOfDay" | "timeZone">,
  lastSentDay: string | null
): boolean {
  const { day, minuteOfDay } = localClock(now, settings.timeZone);
  if (lastSentDay === day) return false;
  return (
    minuteOfDay >= settings.minuteOfDay &&
    minuteOfDay < settings.minuteOfDay + BRIEFING_CATCH_UP_MINUTES
  );
}

// ----------------------------------------------------------------------------
// Formatting — pure, plain text, bounded
// ----------------------------------------------------------------------------

export type Section<T> =
  | { ok: true; value: T }
  | { ok: false; why: "not_connected" | "unavailable" };

export interface BriefingInput {
  now: Date;
  timeZone: string;
  events: Section<CalendarListResult["events"]>;
  unread: Section<GmailListResult>;
}

const MAX_LINE = 90;

function clip(text: string, max = MAX_LINE): string {
  const oneLine = text.replace(/\s+/g, " ").trim();
  return oneLine.length <= max ? oneLine : `${oneLine.slice(0, max - 1)}…`;
}

/** "Name <a@b>" -> "Name"; a bare address stays as it is. */
function senderName(from: string): string {
  const m = /^\s*"?([^"<]+?)"?\s*<[^>]+>\s*$/.exec(from);
  return clip((m?.[1] ?? from).trim(), 40);
}

function timeOf(iso: string, timeZone: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return new Intl.DateTimeFormat("en-IN", {
    timeZone,
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
  }).format(d);
}

function whyText(why: "not_connected" | "unavailable"): string {
  return why === "not_connected"
    ? "Google is not connected in JARVIS."
    : "Could not be read right now.";
}

export function formatBriefing(input: BriefingInput): string {
  const date = new Intl.DateTimeFormat("en-IN", {
    timeZone: input.timeZone,
    weekday: "long",
    day: "numeric",
    month: "long",
  }).format(input.now);

  const lines: string[] = [`Good morning, Sir. ${date}.`, ""];

  lines.push("Calendar");
  if (!input.events.ok) {
    lines.push(`  ${whyText(input.events.why)}`);
  } else if (input.events.value.length === 0) {
    lines.push("  Nothing scheduled today.");
  } else {
    for (const e of input.events.value.slice(0, 10)) {
      const when = e.allDay ? "All day" : timeOf(e.start, input.timeZone);
      lines.push(`  ${when} — ${clip(e.summary || "(no title)")}`);
    }
  }

  lines.push("", "Unread mail");
  if (!input.unread.ok) {
    lines.push(`  ${whyText(input.unread.why)}`);
  } else {
    const { messages, estimatedTotal } = input.unread.value;
    if (messages.length === 0) {
      lines.push("  Inbox is clear.");
    } else {
      const total = estimatedTotal ?? messages.length;
      lines.push(`  ${total} unread. Latest:`);
      for (const m of messages.slice(0, 5)) {
        lines.push(`  • ${senderName(m.from)} — ${clip(m.subject || "(no subject)")}`);
      }
    }
  }

  return lines.join("\n");
}

// ----------------------------------------------------------------------------
// Service
// ----------------------------------------------------------------------------

export interface TelegramBriefingServiceOptions {
  google: BriefingGooglePort | null;
  sender: TelegramSendProvider;
  settings: BriefingSettings;
  now?: () => Date;
}

export class TelegramBriefingService {
  private readonly now: () => Date;

  constructor(private readonly opts: TelegramBriefingServiceOptions) {
    this.now = opts.now ?? (() => new Date());
  }

  private async read<T>(
    action: string,
    params: Record<string, unknown>,
    traceId: string
  ): Promise<Section<T>> {
    if (!this.opts.google) return { ok: false, why: "not_connected" };
    try {
      const result = await this.opts.google.executeTask<T>(
        { action, params },
        { userId: this.opts.settings.userId, source: "jarvis", traceId }
      );
      if (result.success && result.data !== null) return { ok: true, value: result.data };
      return {
        ok: false,
        why: result.status === "not_connected" || result.status === "needs_reauth"
          ? "not_connected"
          : "unavailable",
      };
    } catch {
      return { ok: false, why: "unavailable" };
    }
  }

  /** Reads, formats and sends one briefing. Throws only if the SEND fails. */
  async sendBriefing(signal?: AbortSignal): Promise<{ messageIds: number[] }> {
    const traceId = randomUUID();
    const now = this.now();
    const [events, unread] = await Promise.all([
      this.read<CalendarListResult>(
        "calendar.listUpcomingEvents",
        { limit: 10, windowDays: 1 },
        traceId
      ),
      this.read<GmailListResult>("gmail.listUnread", { limit: 5 }, traceId),
    ]);

    const text = formatBriefing({
      now,
      timeZone: this.opts.settings.timeZone,
      events: events.ok ? { ok: true, value: events.value.events } : events,
      unread,
    });
    return this.opts.sender.sendText(text, signal ? { signal } : undefined);
  }
}

// ----------------------------------------------------------------------------
// Loop — same shape as outcome-worker-scheduler.ts
// ----------------------------------------------------------------------------

export interface TelegramBriefingLoopOptions {
  service: Pick<TelegramBriefingService, "sendBriefing">;
  settings: Pick<BriefingSettings, "minuteOfDay" | "timeZone">;
  lifecycle: ShutdownLifecycle;
  /** Milliseconds between checks. Defaults to one minute. */
  checkIntervalMs?: number;
  now?: () => Date;
  log?: BriefingLog;
}

export interface TelegramBriefingLoop {
  /** Run (or join) one check now. */
  check(): Promise<void>;
  stop(): Promise<void>;
}

const SWEEP_RISK = "EXTERNAL_SIDE_EFFECT" as const;

export function startTelegramBriefingLoop(
  options: TelegramBriefingLoopOptions
): TelegramBriefingLoop {
  const { service, settings, lifecycle } = options;
  const intervalMs = options.checkIntervalMs ?? 60_000;
  const now = options.now ?? (() => new Date());
  const log: BriefingLog =
    options.log ?? ((level, event, meta) => console.log(JSON.stringify({ level, event, ...(meta ?? {}) })));

  let stopped = false;
  let timer: ReturnType<typeof setInterval> | null = null;
  let inFlight: Promise<void> | null = null;
  let seq = 0;
  let lastSentDay: string | null = null;
  let unsubscribe: (() => void) | null = null;

  const run = async (n: number): Promise<void> => {
    const at = now();
    if (!isBriefingDue(at, settings, lastSentDay)) return;
    const { day } = localClock(at, settings.timeZone);
    const handle = lifecycle.trackExecution(`telegram-briefing-${n}-${randomUUID()}`, SWEEP_RISK);
    try {
      const sent = await service.sendBriefing();
      // Set only after a successful send, so a failed send is retried on the
      // next check inside the catch-up window.
      lastSentDay = day;
      log("info", "telegram_briefing_sent", { day, parts: sent.messageIds.length });
    } catch (err) {
      // Message only: the Telegram client already removed the token from it.
      log("warn", "telegram_briefing_failed", {
        day,
        message: err instanceof Error ? err.message : "unknown error",
      });
    } finally {
      handle.complete();
    }
  };

  const check = (): Promise<void> => {
    if (stopped) return Promise.resolve();
    if (inFlight) return inFlight;
    if (!lifecycle.canAcceptNewWork(SWEEP_RISK)) return Promise.resolve();
    const current = run(++seq);
    inFlight = current;
    void current.finally(() => {
      if (inFlight === current) inFlight = null;
    });
    return current;
  };

  const stopTimer = (): void => {
    if (timer !== null) {
      clearInterval(timer);
      timer = null;
    }
  };

  const stop = async (): Promise<void> => {
    if (stopped) return;
    stopped = true;
    stopTimer();
    unsubscribe?.();
    await inFlight;
  };

  unsubscribe = lifecycle.onStateChange((state) => {
    if (state !== "RUNNING") stopTimer();
  });
  timer = setInterval(() => void check(), intervalMs);
  log("info", "telegram_briefing_started", {
    minuteOfDay: settings.minuteOfDay,
    timeZone: settings.timeZone,
    checkIntervalMs: intervalMs,
  });
  void check();

  return { check, stop };
}
