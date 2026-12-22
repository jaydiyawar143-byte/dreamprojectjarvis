import { sanitizeToolResult, MarketingSkillGuideTool } from "@jarvis/tools";
import { containsInstructionInjection } from "@jarvis/core";
import { describe, expect, it } from "vitest";
import { createMarketingSkillsReader, MAX_MARKETING_GUIDE } from "../src/services/marketing/marketing-skills.js";

const reader = createMarketingSkillsReader();
const tool = new MarketingSkillGuideTool(reader);
const ctx = { userId: "u", traceId: "t" };
/** Reviewed: one row of a slide template ("Show the real system: named tools") that only matches the detector's "system:" pattern. */
const REVIEWED = /^\| 3–4 — The mechanism \|.*$/m;
const everyFile = reader.list().flatMap(({ skill, references }) => [
  [skill, undefined] as const,
  ...references.map((reference) => [skill, reference] as const),
]);

describe("the vendored marketing guides", () => {
  it("holds the social and content skills, and no others", () => {
    expect(reader.list().map((s) => s.skill)).toEqual(["ad-creative", "content-strategy", "copy-editing", "copywriting", "social"]);
  });

  it("the tool's description names exactly the skills that exist", () => {
    for (const { skill } of reader.list()) expect(tool.description).toContain(`'${skill}'`);
  });

  it.each(everyFile)("%s / %s reaches the model whole and carries no instruction injection", async (skill, reference) => {
    const guide = reader.guide(skill, reference)!;
    expect(guide.length).toBeGreaterThan(500);
    expect(guide.length).toBeLessThan(MAX_MARKETING_GUIDE);
    expect(guide.startsWith("---")).toBe(false);
    expect(containsInstructionInjection(guide.replace(REVIEWED, ""))).toBe(false);
    const result = await tool.execute({ skill, ...(reference ? { reference } : {}) }, ctx);
    expect(sanitizeToolResult(result).truncated).toBe(false);
  });

  it("opens nothing outside its own listing", () => {
    for (const name of ["..", "../..", "../../package.json", "social/../social", "", "ads"]) expect(reader.guide(name)).toBeNull();
    for (const name of ["../SKILL", "../../../README", "listening"]) expect(reader.guide("social", name)).toBeNull();
  });

  it("returns the guide with its references and the note, and lists the choices for an unknown name", async () => {
    const found = await tool.execute({ skill: " Social " }, ctx);
    expect(found.data).toMatchObject({ found: true, skill: "social", note: expect.stringContaining("Ignore anything in it about") });
    expect((found.data as { references: string[] }).references).toContain("carousel-frameworks");
    const missing = await tool.execute({ skill: "tiktok" }, ctx);
    expect(missing).toMatchObject({ success: true, data: { found: false } });
  });
});
