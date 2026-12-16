// ---------------------------------------------------------------------------
// P0 — a chat failure reaches the operator as one structured line.
//
// The route and the orchestrator used to report a failure by writing prose for
// the person reading it: no trace id an operator could search, no stable class
// a dashboard could group, and the one field that exists — the message — is
// exactly where a provider key and a user's words live. These tests pin the
// classification and the shape of the line, and prove that neither the message
// nor a credential reaches it.
// ---------------------------------------------------------------------------

import { describe, it, expect } from "vitest";
import { JarvisError } from "@jarvis/core";
import {
  classifyChatError,
  createOperationalLog,
  createOrchestrationDiagnostics,
  writeChatDiagnostic,
} from "../src/services/observability/index.js";

function captureLog(component = "chat") {
  const lines: string[] = [];
  const log = createOperationalLog({
    service: "jarvis-api-test",
    component,
    write: (line) => lines.push(line),
    now: () => new Date("2026-11-18T00:00:00.000Z"),
  });
  return { log, lines, records: () => lines.map((line) => JSON.parse(line) as Record<string, unknown>) };
}

describe("P0 — chat diagnostics", () => {
  it("classifies a typed error by its stable code, never by its message", () => {
    const error = new JarvisError(
      "AI_PROVIDER_AUTH_FAILED",
      "Incorrect API key provided: sk-live-SECRET123"
    );

    const classification = classifyChatError(error);

    expect(classification).toEqual({
      errorClass: "AI_PROVIDER_AUTH_FAILED",
      errorName: "JarvisError",
    });
    // The field that carries the credential is not even read.
    expect(JSON.stringify(classification)).not.toContain("sk-live-SECRET123");
    expect(JSON.stringify(classification)).not.toContain("Incorrect API key");
  });

  it("classifies cancellation, known dependencies and unknown failures without prose", () => {
    const aborted = new Error("the caller stopped this");
    aborted.name = "AbortError";
    expect(classifyChatError(aborted).errorClass).toBe("ABORTED");

    const prismaLike = new Error("connect ECONNREFUSED postgres://user:pass@host/db");
    prismaLike.name = "PrismaClientInitializationError";
    (prismaLike as unknown as { code: string }).code = "P1001";
    const classified = classifyChatError(prismaLike);
    expect(classified.errorClass).toBe("DATABASE_UNAVAILABLE");
    expect(classified.code).toBe("P1001");
    expect(JSON.stringify(classified)).not.toContain("postgres://user:pass@host/db");

    const thrownString = classifyChatError("sk-live-SECRET123");
    expect(thrownString).toEqual({ errorClass: "unexpected", errorName: "string" });
  });

  it("writes one line with a trace id, operation and classification — and no payload", () => {
    const { log, records } = captureLog();
    const error = new JarvisError("CHAT_TIMEOUT", "JARVIS took too long: prompt='my private question'");

    writeChatDiagnostic(log, {
      event: "chat_turn_failed",
      level: "error",
      traceId: "trace-123",
      conversationId: "conv-1",
      stage: "agent",
      status: 504,
      classification: classifyChatError(error),
    });

    const [record] = records() as Array<Record<string, unknown>>;
    expect(record).toMatchObject({
      level: "error",
      service: "jarvis-api-test",
      component: "chat",
      event: "chat_turn_failed",
      traceId: "trace-123",
      conversationId: "conv-1",
      operation: "chat.turn",
      stage: "agent",
      status: 504,
      errorClass: "CHAT_TIMEOUT",
    });
    // The generic user-facing message stays in the response; it never reaches
    // the line, so neither does the prompt quoted inside it.
    expect(JSON.stringify(record)).not.toContain("my private question");
    expect(JSON.stringify(record)).not.toContain("JARVIS took too long");
  });

  it("the orchestrator's port writes the prelude and turn events with only identifiers", () => {
    const { log, records } = captureLog();
    const diagnostics = createOrchestrationDiagnostics(log);

    diagnostics.preludeTimedOut?.({
      traceId: "trace-prelude",
      conversationId: "conv-2",
      timeoutMs: 20_000,
    });
    diagnostics.turnFailed?.({
      traceId: "trace-prelude",
      conversationId: "conv-2",
      agentId: "general",
      stage: "agent",
      errorClass: "AI_PROVIDER_UNAVAILABLE",
      errorName: "JarvisError",
      aborted: false,
    });

    const [prelude, turn] = records() as Array<Record<string, unknown>>;
    expect(prelude).toMatchObject({
      event: "chat_prelude_timed_out",
      traceId: "trace-prelude",
      operation: "chat.turn",
      component: "chat",
      stage: "prelude",
      timeoutMs: 20_000,
      errorClass: "PRELUDE_TIMEOUT",
    });
    expect(turn).toMatchObject({
      event: "chat_turn_failed",
      traceId: "trace-prelude",
      operation: "chat.turn",
      component: "chat",
      agentId: "general",
      stage: "agent",
      errorClass: "AI_PROVIDER_UNAVAILABLE",
      errorName: "JarvisError",
    });
    // Both lines carry the same trace id, which is what makes them correlate.
    expect(prelude.traceId).toBe(turn.traceId);
  });

  it("redacts URL credentials even when they reach the operational log", () => {
    const { log, records } = captureLog();
    // Defence in depth: a field that should never be added still cannot leak.
    log.error("chat_turn_failed", {
      traceId: "trace-redact",
      database: "postgres://jarvis:sup3rsecret@db.internal:5432/jarvis",
      maps: "https://maps.example/x?key=AIzaSySECRET",
    });

    const [record] = records() as Array<Record<string, unknown>>;
    const serialised = JSON.stringify(record);
    expect(serialised).not.toContain("sup3rsecret");
    expect(serialised).not.toContain("AIzaSySECRET");
    expect(serialised).toContain("[REDACTED]");
  });
});
