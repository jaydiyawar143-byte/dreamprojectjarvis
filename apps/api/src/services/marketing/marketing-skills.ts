// Reads the vendored social, content and ad copy guides (apps/api/marketing-skills).
//
// The names come from a model, so a file is only ever opened when its name is in
// the listing of that folder: no path is built from anything else.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { MarketingSkillsPort } from "@jarvis/tools";

const ROOT = fileURLToPath(new URL("../../../marketing-skills/skills", import.meta.url));
/** Above the largest vendored file; a test holds every file under it. */
export const MAX_MARKETING_GUIDE = 30_000;

export function createMarketingSkillsReader(): MarketingSkillsPort {
  const skills = readdirSync(ROOT, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => ({
      skill: entry.name,
      references: readdirSync(join(ROOT, entry.name, "references"))
        .filter((file) => file.endsWith(".md"))
        .map((file) => file.slice(0, -3))
        .sort(),
    }))
    .sort((a, b) => a.skill.localeCompare(b.skill));

  return {
    list: () => skills.map((entry) => ({ skill: entry.skill, references: [...entry.references] })),
    guide(skill, reference) {
      const known = skills.find((entry) => entry.skill === skill);
      if (!known || (reference !== undefined && !known.references.includes(reference))) return null;
      const file = reference === undefined ? "SKILL.md" : join("references", `${reference}.md`);
      const body = readFileSync(join(ROOT, known.skill, file), "utf8");
      // The front matter is for the tool that installs skills, not for a reader.
      return body.replace(/^---\n[\s\S]*?\n---\n/, "").trim().slice(0, MAX_MARKETING_GUIDE);
    },
  };
}
