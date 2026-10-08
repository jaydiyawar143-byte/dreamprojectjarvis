// ---------------------------------------------------------------------------
// A number is not a time because it is small.
//
// THE BUG THIS PINS. The clock pattern made "at", the minutes and am/pm/baje
// all optional, so any bare number from 0 to 23 was read as an hour — and only
// the FIRST number in the sentence was ever looked at:
//
//   "Check the top 5 campaigns"            scheduled for 5 PM, and the task was
//                                          stored as "Check the top campaigns"
//   "Check the top 5 campaigns tomorrow    scheduled for 5 PM — the 10 AM the
//    at 10 AM"                             user named was never read
//   "Check the top 50 campaigns at 10"     run IMMEDIATELY — 50 is not an hour,
//                                          so the parser gave up before "at 10"
//
// The rule now: a number is a clock time only when something SAYS so — "at"
// before it, minutes after it, or am/pm/baje — and the time is the first
// number that carries such a marker, not the first number.
//
// Two things are asserted throughout, because the damage was done in two
// places: what `parseSchedulePhrase` reads, and what `detectWorkRequest` then
// keeps as the goal. A quantity that is not a time must still be in the goal.
//
// Every instant is absolute (see schedule-phrase-timezone.test.ts for why).
// ---------------------------------------------------------------------------

import { describe, it, expect } from "vitest";
import { parseSchedulePhrase } from "../src/schedule-phrase.js";
import { detectWorkRequest } from "../src/work-request-detector.js";

/** 09:30 IST, Thursday 8 October 2026 — every clock time below is still ahead today. */
const MORNING = new Date("2026-10-08T04:00:00.000Z");
/** 22:42 IST the same day — every bare hour has passed, which used to roll it to tomorrow. */
const NIGHT = new Date("2026-10-08T17:12:00.000Z");

const parsed = (message: string, now: Date = MORNING) => {
  const phrase = parseSchedulePhrase(message, now);
  return phrase ? { at: phrase.at.toISOString(), matched: phrase.matched } : null;
};

// ---------------------------------------------------------------------------
// 1–9. A quantity, an id, a date, a percentage, an amount: never a time
// ---------------------------------------------------------------------------

describe("a number with no time marker is not a clock time", () => {
  const NOT_A_TIME = [
    // [message, what the detector makes of it]
    ["Check the top 5 campaigns", "EXECUTE"],
    ["Analyze the last 7 days of spend", "EXECUTE"],
    ["Send 3 reminders to the team", "EXECUTE"],
    ["Check campaign 12", "EXECUTE"],
    ["Analyze why CTR dropped 5%", "EXECUTE"],
    ["Verify the 5,000 rupee payment", "EXECUTE"],
    ["Analyze spend on 2026-10-08", "EXECUTE"],
    // A remark, not an instruction: the verb is only mentioned.
    ["The test took 5 seconds", "NONE"],
    ["Summarize the last 5 messages", "EXECUTE"],
  ] as const;

  it.each(NOT_A_TIME)("%s — the parser reads no time", (message) => {
    // At both ends of the day: a bare hour used to resolve to today when it
    // was still ahead and to tomorrow when it had passed.
    expect(parsed(message, MORNING)).toBeNull();
    expect(parsed(message, NIGHT)).toBeNull();
  });

  it.each(NOT_A_TIME)("%s — nothing is scheduled, and the number stays in the goal", (message, type) => {
    for (const now of [MORNING, NIGHT]) {
      const result = detectWorkRequest(message, now);
      expect(result.type, message).toBe(type);
      // The whole sentence, digit for digit, is what gets planned and stored.
      if (result.type !== "NONE") expect(result.goal).toBe(message);
    }
  });
});

// ---------------------------------------------------------------------------
// 10–15. Every documented way of stating a time still schedules
// ---------------------------------------------------------------------------

describe("a number WITH a time marker still schedules, at the same instant as before", () => {
  it.each([
    // [message, instant, matched, goal]
    ["Check my system status at 10", "2026-10-08T04:30:00.000Z", "at 10", "Check my system status"],
    ["At 5 PM check the weather in Balaghat", "2026-10-08T11:30:00.000Z", "At 5 PM", "check the weather in Balaghat"],
    ["Check my system status at 17:30", "2026-10-08T12:00:00.000Z", "at 17:30", "Check my system status"],
    ["Run this tomorrow at 10", "2026-10-09T04:30:00.000Z", "at 10", "Run this"],
    // 05:00 IST on the 9th is 23:30Z on the 8th.
    ["Kal 5 baje system status check karo", "2026-10-08T23:30:00.000Z", "5 baje", "system status check karo"],
    ["In 30 minutes check my system status", "2026-10-08T04:30:00.000Z", "In 30 minutes", "check my system status"],
  ])("%s", (message, at, matched, goal) => {
    expect(parsed(message)).toEqual({ at, matched });

    const result = detectWorkRequest(message, MORNING);
    expect(result.type).toBe("SCHEDULE");
    if (result.type !== "SCHEDULE") return;
    expect(result.at.toISOString()).toBe(at);
    expect(result.goal).toBe(goal);
  });

  it.each([
    // The marker forms one by one: "at", am/pm, hh:mm, baje, and the relative form.
    ["Check my system status at 10 AM", "2026-10-08T04:30:00.000Z", "at 10 AM"],
    ["Check my system status at 10 PM", "2026-10-08T16:30:00.000Z", "at 10 PM"],
    ["Check my system status 10 AM", "2026-10-08T04:30:00.000Z", "10 AM"],
    ["Check my system status 10 PM", "2026-10-08T16:30:00.000Z", "10 PM"],
    ["Check my system status 17:30", "2026-10-08T12:00:00.000Z", "17:30"],
    // 05:00 IST has passed at 09:30, so a bare clock rolls to tomorrow.
    ["5 baje system status check karo", "2026-10-08T23:30:00.000Z", "5 baje"],
    ["In 2 hours check my system status", "2026-10-08T06:00:00.000Z", "In 2 hours"],
    ["Check my system status tomorrow at 10", "2026-10-09T04:30:00.000Z", "at 10"],
  ])("%s", (message, at, matched) => {
    expect(parsed(message)).toEqual({ at, matched });
  });
});

// ---------------------------------------------------------------------------
// 16–20. A quantity AND a time: the time is the one that says it is a time
// ---------------------------------------------------------------------------

describe("when a sentence holds both a quantity and a time, the marked time wins", () => {
  it.each([
    // [message, instant, matched, goal]
    ["Check the top 5 campaigns tomorrow at 10 AM", "2026-10-09T04:30:00.000Z", "at 10 AM", "Check the top 5 campaigns"],
    // 50 is not an hour. The parser used to stop there and the work ran at once.
    ["Check the top 50 campaigns at 10", "2026-10-08T04:30:00.000Z", "at 10", "Check the top 50 campaigns"],
    ["Send 3 reminders tomorrow at 10 AM", "2026-10-09T04:30:00.000Z", "at 10 AM", "Send 3 reminders"],
    ["Check the top 5 campaigns at 6 PM", "2026-10-08T12:30:00.000Z", "at 6 PM", "Check the top 5 campaigns"],
    ["Check rows 5-10 at 17:30", "2026-10-08T12:00:00.000Z", "at 17:30", "Check rows 5-10"],
  ])("%s", (message, at, matched, goal) => {
    expect(parsed(message)).toEqual({ at, matched });

    const result = detectWorkRequest(message, MORNING);
    expect(result.type).toBe("SCHEDULE");
    if (result.type !== "SCHEDULE") return;
    expect(result.at.toISOString()).toBe(at);
    // The quantity is the work; only the time phrase is taken out.
    expect(result.goal).toBe(goal);
  });
});

describe("the time phrase is removed where the parser read it", () => {
  // The goal used to be cleaned by searching the sentence for the matched TEXT.
  // Once the time may sit after a quantity, that text can occur earlier inside
  // another word — "at 10" is the tail of "that 10" and of "stat 10" — and the
  // search cut the quantity out and left the time in.
  it.each([
    ["Check that 10 campaigns are live at 10", "Check that 10 campaigns are live"],
    ["Check the stat 10 times at 10", "Check the stat 10 times"],
    ["Check what 6 teams reported tomorrow at 6", "Check what 6 teams reported"],
  ])("%s", (message, goal) => {
    const result = detectWorkRequest(message, MORNING);
    expect(result.type).toBe("SCHEDULE");
    if (result.type !== "SCHEDULE") return;
    expect(result.goal).toBe(goal);
  });

  it("reports where the phrase starts, so a caller can remove exactly that", () => {
    const message = "Check that 10 campaigns are live at 10";
    const phrase = parseSchedulePhrase(message, MORNING)!;
    expect(message.slice(phrase.index, phrase.index + phrase.matched.length)).toBe("at 10");
    expect(phrase.index).toBe(message.lastIndexOf("at 10"));

    const relative = "Please check my system status in 30 minutes";
    expect(parseSchedulePhrase(relative, MORNING)!.index).toBe(relative.indexOf("in 30 minutes"));
  });
});

// ---------------------------------------------------------------------------
// What this change deliberately does NOT decide
// ---------------------------------------------------------------------------

describe("forms that are ambiguous stay unscheduled rather than guessed", () => {
  it.each(["Check my system status tomorrow 10", "Kal 9 system status check karo"])(
    "%s — a day beside a bare number is asked about, not scheduled",
    (message) => {
      expect(parsed(message)).toBeNull();
      // The existing clarification: "I need a specific time".
      expect(detectWorkRequest(message, MORNING).type).toBe("NEEDS_TIME");
    }
  );

  it.each([
    "Check my system status by 5",
    "Check my system status around 5",
    "Check my system status after 6",
  ])("%s — by/around/after are not scheduling markers", (message) => {
    expect(parsed(message)).toBeNull();
  });
});
