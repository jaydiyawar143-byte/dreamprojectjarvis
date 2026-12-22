// Word matching in memory recall. Pure contract: no I/O, no clock.
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import {
  MEMORY_WORD_MATCH_FLOOR_RELIEF,
  MEMORY_WORD_MATCH_MAX_WORDS,
  MEMORY_WORD_MATCH_MINIMUM,
  isMemoryRecallable,
  memorySubjectWords,
  memoryWordMatch,
} from "../src/memory-word-match.js";
import { MEMORY_SIMILARITY_FLOOR, MEMORY_WORD_MATCH_BOOST, scoreMemoryRelevance } from "../src/memory-relevance.js";

describe("the subject words of a message", () => {
  it("leave out grammar and the framing every memory shares, in English and Hinglish", () => {
    expect(memorySubjectWords("What does the user prefer for LeadVexo captions?")).toEqual(["leadvexo", "caption"]);
    expect(memorySubjectWords("mera Balaghat wala office kahan hai")).toEqual(["balaghat", "office"]);
    expect(memorySubjectWords("What was this? How does it do that?")).toEqual([]);
    expect(memorySubjectWords("")).toEqual([]);
  });

  it("are distinct, bounded, and hold no LIKE wildcard", () => {
    expect(memorySubjectWords("Caption captions CAPTION")).toEqual(["caption"]);
    const many = Array.from({ length: 40 }, (_, i) => `topic${i}`).join(" ");
    expect(memorySubjectWords(many)).toHaveLength(MEMORY_WORD_MATCH_MAX_WORDS);
    for (const word of memorySubjectWords("100% off_season c\\d '; DROP TABLE x --")) expect(word).toMatch(/^[\p{L}\p{M}\p{N}]+$/u);
  });

  it("keep short codes and other scripts", () => {
    expect(memorySubjectWords("the Q3 plan")).toEqual(["q3", "plan"]);
    expect(memorySubjectWords("बालाघाट")).toEqual(["बालाघाट"]);
  });
});

describe("the match", () => {
  it("is the share of subject words the memory contains, as whole words", () => {
    const words = memorySubjectWords("LeadVexo captions");
    expect(memoryWordMatch(words, "User prefers short captions for LeadVexo.")).toBe(1);
    expect(memoryWordMatch(words, "User prefers a short caption.")).toBe(0.5);
    expect(memoryWordMatch(words, "User lives in Balaghat.")).toBe(0);
    expect(memoryWordMatch(["art"], "User starts early.")).toBe(0);
    expect(memoryWordMatch([], "anything")).toBe(0);
  });
});

describe("the floor", () => {
  const floor = MEMORY_SIMILARITY_FLOOR;

  it("is unchanged for a memory that shares no words", () => {
    expect(isMemoryRecallable(floor, 0, floor)).toBe(true);
    expect(isMemoryRecallable(floor - 0.01, 0, floor)).toBe(false);
  });

  it("is relaxed by a fixed amount for one that shares at least half", () => {
    expect(isMemoryRecallable(floor - 0.05, MEMORY_WORD_MATCH_MINIMUM, floor)).toBe(true);
    expect(isMemoryRecallable(floor - 0.05, MEMORY_WORD_MATCH_MINIMUM - 0.01, floor)).toBe(false);
  });

  it("never admits an unrelated memory, even one that shares every word", () => {
    expect(isMemoryRecallable(floor - MEMORY_WORD_MATCH_FLOOR_RELIEF - 0.01, 1, floor)).toBe(false);
  });
});

describe("the score", () => {
  const now = new Date("2026-12-22T12:00:00.000Z");
  const memory = { id: "m", createdAt: now, confidence: 0.7, importance: 0.5, metadata: {}, sourceType: "USER" };
  const score = (semantic: number, match?: number) => scoreMemoryRelevance(memory, semantic, now, undefined, match).finalScore;

  it("is unchanged without a match, and rises with one", () => {
    expect(score(0.5, 0)).toBe(score(0.5));
    expect(score(0.5, 0.5)).toBeGreaterThan(score(0.5));
    expect(score(0.5, 1)).toBeGreaterThan(score(0.5, 0.5));
  });

  it("closes at most the boost's share of the distance to 1, whatever it is given", () => {
    const base = score(0.5);
    expect(score(0.5, 1)).toBeCloseTo(base + (1 - base) * MEMORY_WORD_MATCH_BOOST, 12);
    expect(score(0.5, 99)).toBe(score(0.5, 1));
    expect(score(0.5, Number.NaN)).toBe(base);
    expect(score(1, 1)).toBeLessThanOrEqual(1);
  });
});

it("reads no clock, randomness, environment, network, database or filesystem", () => {
  const source = readFileSync(new URL("../src/memory-word-match.ts", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  for (const forbidden of ["Date.now", "new Date()", "Math.random", "process.env", "fetch(", "risma", "@jarvis/", "node:"]) expect(source).not.toContain(forbidden);
});
