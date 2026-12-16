// ---------------------------------------------------------------------------
// Proposals — the Proposals page's router.
//
// The real router on a real Express app, driven over HTTP, with a stand-in
// executor that records WHICH tool each endpoint runs, with WHICH parameters,
// as WHOM. The router implements nothing: every endpoint is one tool call.
// ---------------------------------------------------------------------------

import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import express from "express";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { PROPOSAL_TOOL_IDS, type ITokenService, type ToolExecutionRequest, type ToolExecutionResult } from "@jarvis/core";
import { createProposalsRouter } from "../src/routes/proposals.js";

const T = PROPOSAL_TOOL_IDS;
const TOKENS: Record<string, { userId: string; role: string; email: string }> = {
  "token-owner": { userId: "user-owner", role: "owner", email: "owner@test.local" },
};
const tokenService = { verifyAccessToken: (token: string) => TOKENS[token] ?? null } as unknown as ITokenService;

const completed = (data: unknown): ToolExecutionResult => ({ executionId: "e", toolId: "x", status: "completed", result: { success: true, data }, startedAt: new Date() });
const refused = (code: string, message: string): ToolExecutionResult => ({
  executionId: "e",
  toolId: "x",
  status: "failed",
  error: message,
  result: { success: false, error: message, metadata: { code } },
  startedAt: new Date(),
});

let executed: ToolExecutionRequest[];
let nextResult: ToolExecutionResult;
const executor = {
  async execute(request: ToolExecutionRequest): Promise<ToolExecutionResult> {
    executed.push(request);
    return nextResult;
  },
};

let server: Server;
let base: string;

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use("/api/v1/proposals", createProposalsRouter({ tokenService, executor }));
  server = app.listen(0);
  await new Promise<void>((r) => server.once("listening", () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1/proposals`;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));
beforeEach(() => {
  executed = [];
  nextResult = completed({ ok: true });
});

const call = (path: string, init: RequestInit = {}, token: string | null = "token-owner") =>
  fetch(base + path, { ...init, headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) } });

describe("proposals router", () => {
  it("refuses without a verified token and runs nothing", async () => {
    expect((await call("/settings", {}, null)).status).toBe(401);
    expect((await call("/settings", {}, "forged")).status).toBe(401);
    expect(executed).toHaveLength(0);
  });

  it("each endpoint is one tool call as the token's user", async () => {
    await call("/settings");
    await call("/settings", { method: "PUT", body: JSON.stringify({ settings: { co: { address: "x" } } }) });
    await call("");
    await call("/abc123");
    expect(executed.map((e) => e.toolId)).toEqual([T.settingsGet, T.settingsUpdate, T.list, T.get]);
    expect(executed.every((e) => e.userId === "user-owner")).toBe(true);
    expect(executed[1]!.params).toEqual({ settings: { co: { address: "x" } } });
    expect(executed[3]!.params).toEqual({ proposalId: "abc123" });
  });

  it("passes only the known create fields; a user id in the body is ignored", async () => {
    const res = await call("", { method: "POST", body: JSON.stringify({ client: "Legaacy", package: "Growth", userId: "someone-else", evil: 1 }) });
    expect(res.status).toBe(201);
    expect(executed[0]!.toolId).toBe(T.create);
    expect(executed[0]!.params).toEqual({ client: "Legaacy", package: "Growth" });
    expect(executed[0]!.userId).toBe("user-owner");
  });

  it("a settings body that is not an object runs nothing", async () => {
    expect((await call("/settings", { method: "PUT", body: JSON.stringify({ settings: [1] }) })).status).toBe(400);
    expect(executed).toHaveLength(0);
  });

  it("maps the service's refusals to HTTP", async () => {
    nextResult = refused("NOT_FOUND", "That proposal was not found.");
    const r1 = await call("/missing");
    expect(r1.status).toBe(404);
    nextResult = refused("UNAVAILABLE", "Bank details cannot be saved on this server.");
    const r2 = await call("/settings", { method: "PUT", body: JSON.stringify({ settings: {} }) });
    expect(r2.status).toBe(503);
    expect(((await r2.json()) as { error: { message: string } }).error.message).toContain("Bank details");
  });

  it("an id that is not an id never reaches a tool", async () => {
    expect((await call("/" + encodeURIComponent("../etc"))).status).toBe(404);
    expect(executed).toHaveLength(0);
  });
});
