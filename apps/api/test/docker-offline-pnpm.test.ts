// The API and web containers start through `pnpm` (docker-compose.yml) as the
// unprivileged `node` user. Corepack keeps a prepared pnpm in the preparing
// user's home unless COREPACK_HOME says otherwise, so pnpm prepared by root was
// invisible to `node` and downloaded from npm at every container start — and
// neither service started without the internet.
//
// Read from the files, so this fails if the shared location, the order or the
// pinned version drift. That a container really starts offline is proven by
// running the image, not here.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const read = (path: string) => readFileSync(new URL(`../../../${path}`, import.meta.url), "utf8").replace(/\r\n/g, "\n");

const dockerfile = read("Dockerfile");
const instructions = dockerfile
  .split("\n")
  .filter((line) => !line.trimStart().startsWith("#"))
  .join("\n");
const base = instructions.slice(instructions.indexOf("AS base"), instructions.indexOf("AS deps"));

describe("Dockerfile — pnpm is in the image for the user that runs it", () => {
  it("prepares pnpm in a shared directory, set before it is prepared", () => {
    const home = base.match(/^ENV COREPACK_HOME=(\S+)$/m);
    expect(home?.[1]).toBeDefined();
    expect(home![1]).not.toMatch(/^\/(root|home)\b/);
    expect(base.indexOf("ENV COREPACK_HOME=")).toBeLessThan(base.indexOf("corepack prepare"));
  });

  it("never points the runtime stage somewhere else", () => {
    expect(instructions.match(/COREPACK_HOME/g)).toHaveLength(1);
  });

  it("prepares exactly the pnpm version the repository pins", () => {
    const pinned = (JSON.parse(read("package.json")) as { packageManager: string }).packageManager;
    expect(base).toContain(`corepack prepare ${pinned} --activate`);
  });
});
