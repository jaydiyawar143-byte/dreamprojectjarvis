// Phase 19.6 — the HTTPS front door the desktop agent calls.
//
// The agent calls https://localhost:3102/api/v1/desktop-agent/*. Caddy
// terminates TLS there and must hand that path, byte-exact, to the API: the
// agent's signature covers the path, and the agent refuses redirects. Read from
// the files themselves, so this fails if Caddy, compose, the router mount or the
// agent's own prefix drift apart.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const read = (path: string) => readFileSync(new URL(`../../../${path}`, import.meta.url), "utf8").replace(/\r\n/g, "\n");

const caddy = read("Caddyfile");
const compose = read("docker-compose.yml");
const agentClient = read("apps/desktop-agent/src/Jarvis.DesktopAgent.Core/AgentClient.cs");
const apiIndex = read("apps/api/src/index.ts");

const hostPort = (service: string, inner: string) => {
  const from = compose.indexOf(`\n  ${service}:\n`);
  return compose.slice(from).match(new RegExp(`- "(?:127\\.0\\.0\\.1:)?(\\d+):${inner}"`))?.[1];
};

/** The upstream of the `handle` block whose matcher is `matcher` ("" = the catch-all). */
const upstream = (matcher: string) =>
  caddy.match(new RegExp(`handle${matcher ? ` ${matcher.replace("*", "\\*")}` : ""} \\{\\s+reverse_proxy (\\S+)`))?.[1];

describe("Caddyfile — the desktop agent's route", () => {
  it("listens on the https origin the agent is configured with", () => {
    expect(caddy).toMatch(/^https:\/\/localhost:3102 \{/m);
    expect(caddy).toContain("tls internal");
  });

  it("sends /api/* to the port compose publishes the API on", () => {
    expect(hostPort("api", "3001")).toBe("3101");
    expect(upstream("/api/*")).toBe("localhost:3101");
  });

  it("sends everything else to the web app's published port", () => {
    expect(hostPort("web", "3000")).toBe("3100");
    expect(upstream("")).toBe("localhost:3100");
  });

  it("agrees with the prefix the agent calls and the prefix the API mounts", () => {
    const prefix = agentClient.match(/Prefix = "([^"]+)"/)?.[1];
    expect(prefix).toBe("/api/v1/desktop-agent/");
    expect(prefix?.startsWith("/api/")).toBe(true);
    expect(apiIndex).toContain('app.use("/api/v1/desktop-agent", createDesktopAgentRouter');
  });

  it("never redirects or rewrites the signed path, and never weakens TLS", () => {
    expect(caddy).toContain("auto_https disable_redirects");
    expect(caddy).not.toMatch(/^\s*(redir|rewrite|uri|handle_path)\b/m);
    expect(caddy).not.toMatch(/insecure_skip_verify|tls_insecure|http:\/\//);
  });
});
