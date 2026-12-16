// ---------------------------------------------------------------------------
// P0 — the bounded chat turn.
//
// A chat request used to have no deadline anywhere: the browser waited forever,
// the route awaited whatever the orchestrator did, and the orchestrator awaited
// agent initialisation plus three retrievals before it ever asked a model for a
// word. A dependency that stalls therefore produced no answer AND no error,
// which is the one outcome a person cannot act on.
//
// This module is the shared vocabulary for bounding that. It holds:
//
//   the defaults            how long a turn may take, and how much of it the
//                           pre-model prelude may spend
//   the resolver            a caller-supplied value, bounded, or the default
//   the outcome             TIMEOUT / ABORTED / SETTLED, kept apart on purpose
//   the race                one helper that enforces a deadline without ever
//                           leaving an unhandled rejection behind
//
// Pure: no timers of its own beyond the one a caller starts through the global
// clock, no I/O, no logging. Everything observable happens at the call site.
// ---------------------------------------------------------------------------

import { JarvisError } from "./types/errors.js";

/**
 * How long one typed or spoken turn may take, end to end.
 *
 * Chosen to sit above a legitimate slow turn — a tool round trip plus a model
 * answer — and below the point where a person assumes the app is broken. It is
 * a bound, not a target: nothing here makes a normal answer faster.
 */
export const DEFAULT_CHAT_TURN_TIMEOUT_MS = 120_000;

/**
 * The smallest deadline a caller may ask for.
 *
 * A bound below a second would fire during ordinary work and turn a working
 * turn into a timeout; a caller who wants to fail faster is asking for a
 * different feature. One second is a floor, not a target.
 */
export const MIN_CHAT_TURN_TIMEOUT_MS = 1_000;

/** The largest deadline a caller may ask for: two turns must not hold a worker forever. */
export const MAX_CHAT_TURN_TIMEOUT_MS = 600_000;

/**
 * How much of a turn the PRE-MODEL prelude may spend.
 *
 * The prelude is agent resolution, agent initialisation, memory recall,
 * knowledge retrieval and the skill block. None of it is the answer, and all of
 * it sits in front of the first token. Bounded separately from the turn so a
 * stalled retriever costs a degraded answer rather than a dead one: when this
 * expires the turn continues WITHOUT retrieved context and the degradation is
 * recorded, rather than silently dropping retrieval for every turn.
 */
export const DEFAULT_CHAT_PRELUDE_TIMEOUT_MS = 20_000;

/** The largest prelude bound: it must never consume a whole turn. */
export const MAX_CHAT_PRELUDE_TIMEOUT_MS = 120_000;

/**
 * The smallest prelude bound.
 *
 * Lower than the turn's floor on purpose: a retrieval is allowed to be expected
 * to finish quickly, and a deployment that wants a tight prelude is asking for
 * a degraded answer rather than a shorter one. It still cannot be zero.
 */
export const MIN_CHAT_PRELUDE_TIMEOUT_MS = 250;

/** What a person sees when their turn was stopped by the deadline. */
export const CHAT_TIMEOUT_MESSAGE =
  "JARVIS took too long to respond. The request was stopped — you can try again.";

/** What a caller is told when its own signal cancelled the turn. */
export const CHAT_CANCELLED_MESSAGE = "The request was cancelled.";

/**
 * A finite, positive number of milliseconds inside `[min, max]`, else
 * `fallback`.
 *
 * Callers get a bound they asked for only while it is a bound that makes sense;
 * a zero, a negative, a NaN or an absurd value falls back rather than producing
 * a turn that expires instantly or never.
 */
export function resolveBoundedMs(
  candidate: unknown,
  fallback: number,
  min: number,
  max: number
): number {
  const value =
    typeof candidate === "string" && candidate.trim() !== "" ? Number(candidate) : candidate;
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  const rounded = Math.floor(value);
  if (rounded < min || rounded > max) return fallback;
  return rounded;
}

/** The turn deadline: a caller's value inside the bounds, else the default. */
export function resolveChatTurnTimeoutMs(candidate?: unknown): number {
  return resolveBoundedMs(
    candidate,
    DEFAULT_CHAT_TURN_TIMEOUT_MS,
    MIN_CHAT_TURN_TIMEOUT_MS,
    MAX_CHAT_TURN_TIMEOUT_MS
  );
}

/** The prelude deadline: a caller's value inside the bounds, else the default. */
export function resolveChatPreludeTimeoutMs(candidate?: unknown): number {
  return resolveBoundedMs(
    candidate,
    DEFAULT_CHAT_PRELUDE_TIMEOUT_MS,
    MIN_CHAT_PRELUDE_TIMEOUT_MS,
    MAX_CHAT_PRELUDE_TIMEOUT_MS
  );
}

/**
 * A turn that ran past its deadline.
 *
 * A `JarvisError`, so every existing error path — the orchestrator's catch, the
 * route's status mapping, the response envelope — handles it without a special
 * case. The code is what a client branches on; the message is what a person
 * reads.
 */
export class ChatDeadlineError extends JarvisError {
  constructor(timeoutMs: number) {
    super("CHAT_TIMEOUT", CHAT_TIMEOUT_MESSAGE, { timeoutMs });
    this.name = "ChatDeadlineError";
  }
}

/**
 * How a bounded operation ended.
 *
 * SETTLED carries the value. TIMEOUT and ABORTED are deliberately separate:
 * a deadline expiring is the server's decision and deserves an error the user
 * can retry, while a caller's abort is the caller's decision and deserves
 * silence. Collapsing them is how "you cancelled this" turns into "the network
 * failed".
 */
export type DeadlineOutcome<T> =
  | { kind: "settled"; value: T }
  | { kind: "timeout" }
  | { kind: "aborted" };

export interface RaceWithDeadlineOptions {
  timeoutMs: number;
  signal?: AbortSignal | null;
}

/**
 * Resolves with how `work` ended, within `timeoutMs`.
 *
 * Three properties matter and each is a bug that has bitten this codebase
 * before:
 *
 *   NO DANGLING TIMER. The timer is cleared on every path, including the one
 *   where `work` settles first.
 *
 *   NO LISTENER LEAK. The signal listener is removed once the race is decided.
 *
 *   NO UNHANDLED REJECTION. When the deadline wins, `work` may still reject
 *   later — a provider call that times out two seconds after the turn was
 *   answered. Its rejection is observed here and discarded, so the process
 *   does not report an error nobody can act on.
 *
 * The work itself is NOT cancelled by this function: a promise cannot be
 * cancelled from outside. Callers that own an AbortController abort it when the
 * outcome is `timeout`, and cancellation-aware work stops at its next
 * checkpoint. Work that cannot be cancelled is documented at the call site.
 */
export function raceWithDeadline<T>(
  work: Promise<T>,
  options: RaceWithDeadlineOptions
): Promise<DeadlineOutcome<T>> {
  const { timeoutMs, signal } = options;

  return new Promise<DeadlineOutcome<T>>((resolve, reject) => {
    let decided = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const cleanup = () => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      signal?.removeEventListener("abort", onAbort);
    };

    const settle = (outcome: DeadlineOutcome<T>) => {
      if (decided) return;
      decided = true;
      cleanup();
      resolve(outcome);
    };

    const fail = (error: unknown) => {
      if (decided) return;
      decided = true;
      cleanup();
      reject(error);
    };

    function onAbort() {
      settle({ kind: "aborted" });
    }

    if (signal?.aborted) {
      settle({ kind: "aborted" });
      return;
    }

    signal?.addEventListener("abort", onAbort, { once: true });

    // A non-positive bound means "already expired", not "wait forever".
    timer = setTimeout(() => settle({ kind: "timeout" }), Math.max(0, timeoutMs));

    work.then(
      (value) => settle({ kind: "settled", value }),
      (error) => fail(error)
    );
  });
}
