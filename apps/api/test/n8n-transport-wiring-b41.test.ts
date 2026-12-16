// n8n Phase B.4-1 — the API reads the deployment's n8n connection only by name.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const SRC = fileURLToPath(new URL("../src", import.meta.url));
const files = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? files(path) : path.endsWith(".ts") ? [path] : [];
  });

describe("the deployment n8n configuration", () => {
  const code = files(SRC).map((path) => ({ path: path.slice(SRC.length + 1).replaceAll("\\", "/"), text: readFileSync(path, "utf8") }));

  it("is never built by an explicit builder called with nothing", () => {
    for (const { path, text } of code) {
      expect(text, path).not.toMatch(/createN8n(Mcp|Sandbox)?Config\(\s*\)/);
      expect(text, path).not.toMatch(/createN8nSandboxClient\(\s*\)/);
    }
  });

  // B.4-1.1 — a customer's connection can only be built with the outbound policy.
  it("is never built by API code from loose values, so no connection skips the policy", () => {
    for (const { path, text } of code) {
      expect(text, path).not.toMatch(/createN8nConfig\s*\(|createGuardedOutbound/);
    }
  });

  it("is read through the FromEnv functions at the known operator sites only", () => {
    const sites = code.filter(({ text }) => /createN8n(Mcp|Sandbox)?ConfigFromEnv/.test(text)).map((f) => f.path).sort();
    expect(sites).toEqual([
      "index.ts",
      "services/container.ts",
      "services/integration-registry.ts",
      "services/integrations/environment.ts",
      "services/n8n-sandbox/config.ts",
    ]);
  });
});
