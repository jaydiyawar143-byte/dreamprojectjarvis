// ---------------------------------------------------------------------------
// P0 — the diagnostics a chat turn writes.
//
// The chat route and the orchestrator used to report a failure by returning a
// message: the route answered `{ success: false }` and an operator had a trace
// id with nothing attached to it. A turn that failed in the model, in a
// retrieval, or in the code around them produced no line an operator could
// find, and the one text that did exist was written for the person reading it.
//
// This module is the one place a chat failure becomes a log record. It exists
// to enforce three properties that are easy to lose one call site at a time:
//
//   IDENTIFIERS AND CLASSIFICATIONS ONLY. A record carries a trace id, an
//   operation, a stage and a stable class. It never carries `error.message`,
//   an exception's `cause`, a prompt, a parameter or a response body — those
//   are exactly where a credential and a user's words live.
//
//   ONE VOCABULARY. The route and the orchestrator classify through the same
//   allowlist and the same names, so two lines from one turn correlate, and a
//   dashboard can group `CHAT_TIMEOUT` across both.
//
//   NO SECOND REDACTOR. Records go through `OperationalLog`, which already
//   applies the audit system's redaction. This module adds a classification,
//   not a place to write prose that redaction would have to catch later.
// ---------------------------------------------------------------------------

import { JarvisError } from "@jarvis/core";
import type { OrchestrationDiagnostics } from "@jarvis/core";
import type { LogLevel, OperationalLog } from "./operational-log.js";

/** A machine code an error may carry, when it looks like one. */
const SAFE_CODE = /^[A-Z0-9_]{1,40}$/;

/**
 * The stable classification an error gets.
 *
 * `errorClass` is what a dashboard groups on, `errorName` is the constructor
 * that produced it, `code` is the driver's own machine code when it has one.
 * None of the three is prose, which is what makes them safe to log.
 */
export interface ChatErrorClassification {
  errorClass: string;
  errorName?: string;
  code?: string;
}

/**
 * The error classes this deployment already knows, by the name JavaScript gives
 * them. Anything not here is `unexpected`, which is the correct amount of
 * information for a class nobody has taught the log about yet.
 */
const NAME_CLASSES: Readonly<Record<string, string>> = {
  AbortError: "ABORTED",
  TimeoutError: "TIMEOUT",
  ZodError: "INVALID_INPUT",
  PrismaClientKnownRequestError: "DATABASE_ERROR",
  PrismaClientUnknownRequestError: "DATABASE_ERROR",
  PrismaClientValidationError: "DATABASE_ERROR",
  PrismaClientRustPanicError: "DATABASE_ERROR",
  PrismaClientInitializationError: "DATABASE_UNAVAILABLE",
};

/**
 * Classify a thrown value for a log line.
 *
 * A `JarvisError` already carries the deployment's stable code; its message
 * does not travel. Everything else is classified by name against the allowlist,
 * with a driver code included only when it is shaped like a code. The message is
 * never read: that is the one field guaranteed to contain the user's words or a
 * dependency's account of a credential.
 */
export function classifyChatError(error: unknown): ChatErrorClassification {
  if (error instanceof JarvisError) {
    return {
      errorClass: error.code,
      errorName: error.name,
    };
  }

  if (error instanceof Error) {
    const errorName = error.name || "Error";
    const code = (error as { code?: unknown }).code;
    return {
      errorClass: NAME_CLASSES[errorName] ?? "unexpected",
      errorName,
      ...(typeof code === "string" && SAFE_CODE.test(code) ? { code } : {}),
    };
  }

  // A thrown string, number or object. Its type is the only safe fact.
  return { errorClass: "unexpected", errorName: typeof error };
}

/** The events a chat turn may report. Fixed names, so grouping never guesses. */
export type ChatDiagnosticEvent =
  | "chat_turn_failed"
  | "chat_turn_timed_out"
  | "chat_turn_cancelled"
  | "chat_prelude_timed_out";

export interface ChatDiagnosticInput {
  event: ChatDiagnosticEvent;
  level: LogLevel;
  /** The trace id the chat route minted; the same one its response carries. */
  traceId: string;
  conversationId?: string;
  agentId?: string;
  stage?: string;
  classification?: ChatErrorClassification;
  /** The bound that expired, for a timeout line. */
  timeoutMs?: number;
  /** The HTTP status the route answered with, when it answered at all. */
  status?: number;
}

/**
 * Write one chat diagnostic through the operational log.
 *
 * The operation is fixed (`chat.turn`) so that both the route's line and the
 * orchestrator's line from one turn are found by one query. Component comes
 * from the log's child, never from a caller.
 */
export function writeChatDiagnostic(log: OperationalLog, input: ChatDiagnosticInput): void {
  const classification = input.classification;
  log[input.level](input.event, {
    traceId: input.traceId,
    operation: "chat.turn",
    ...(input.conversationId ? { conversationId: input.conversationId } : {}),
    ...(input.agentId ? { agentId: input.agentId } : {}),
    ...(input.stage ? { stage: input.stage } : {}),
    ...(input.status !== undefined ? { status: input.status } : {}),
    ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
    ...(classification
      ? {
          errorClass: classification.errorClass,
          ...(classification.errorName ? { errorName: classification.errorName } : {}),
          ...(classification.code ? { code: classification.code } : {}),
        }
      : {}),
  });
}

/**
 * The orchestrator's diagnostics port, over this deployment's log.
 *
 * `@jarvis/agents` cannot know how a log line is written, so it is handed this
 * instead. The agent id and stage travel because they are what an operator uses
 * to tell "the model failed" from "a retrieval failed before the model ran";
 * the message never does.
 */
export function createOrchestrationDiagnostics(log: OperationalLog): OrchestrationDiagnostics {
  const chatLog = log.child("chat");

  return {
    preludeTimedOut({ traceId, conversationId, timeoutMs }) {
      writeChatDiagnostic(chatLog, {
        event: "chat_prelude_timed_out",
        level: "warn",
        traceId,
        ...(conversationId ? { conversationId } : {}),
        stage: "prelude",
        timeoutMs,
        classification: { errorClass: "PRELUDE_TIMEOUT" },
      });
    },

    turnFailed({ traceId, conversationId, agentId, stage, errorClass, errorName }) {
      writeChatDiagnostic(chatLog, {
        event: "chat_turn_failed",
        level: "error",
        traceId,
        ...(conversationId ? { conversationId } : {}),
        ...(agentId ? { agentId } : {}),
        stage,
        classification: {
          errorClass,
          ...(errorName ? { errorName } : {}),
        },
      });
    },
  };
}
