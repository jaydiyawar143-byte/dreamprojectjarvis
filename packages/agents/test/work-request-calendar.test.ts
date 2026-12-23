import { describe, expect, it } from "vitest";
import { detectWorkRequest } from "../src/work-request-detector.js";

const NOW = new Date("2026-12-23T12:00:00Z");

describe("a calendar event's time is not a time to run at", () => {
  it.each([
    'Kal (24 December 2026) subah 11:00 se 11:15 baje tak "Jarvis Test" naam ka calendar event banao.',
    "kal 4 baje meeting bana do",
    "schedule a meeting tomorrow at 4 pm",
    "create a calendar event tomorrow at 10 am",
    "kal 4 baje ki meeting cancel karo",
    'Usi "Jarvis Test" event ka naya approval card bana do.',
  ])("leaves %s to the assistant", (message) => {
    expect(detectWorkRequest(message, NOW).type).toBe("NONE");
  });

  it.each(["kal 10 baje meri meetings check karo", "tomorrow at 10 am check my system status"])(
    "still schedules %s",
    (message) => {
      expect(detectWorkRequest(message, NOW).type).toBe("SCHEDULE");
    }
  );
});
