// ---------------------------------------------------------------------------
// Integration Reliability, Stage 2 — the Enabled / Disabled switch, enforced
// where tools run.
//
// A user can switch an integration off without discarding its credential. This
// is the gate that makes the switch mean something for every tool:
//
//   createIntegrationStateToolGate   a `ToolAccessGate`: the executor and the
//                                    orchestrator ask it, with the shared-
//                                    connection gate, before any approval exists
//   composeToolAccessGates           shared-connection FIRST, then this one
//   createStrictEnabledReader        the same strict read, for the Google
//                                    services, which ask a boolean question
//
// WHAT IT DECIDES (`@jarvis/core`, `tool-integration-state.ts`)
//   absent / enabled   allow
//   disabled           refuse
//   corrupt            refuse    — never "enabled"
//   read failed        refuse    — never "enabled"
//
// WHAT IT NEVER DOES
//   - cache. A toggle takes effect on the next call.
//   - read a user from anywhere but the call (`userId` is the server-resolved
//     identity the executor was handed).
//   - say why a state was unreadable, or print what it held. The refusal is one
//     of two fixed sentences; the log line carries ids and a reason kind only.
//   - decide anything about ownership. That is the shared-connection gate's, and
//     it runs first, so an outsider is told the one "not available" answer and
//     never learns whether an integration is switched on.
// ---------------------------------------------------------------------------

import {
  classifyToolForIntegrationState,
  integrationDisabledReason,
  integrationStateUnavailableReason,
  type IntegrationId,
  type ToolAccessGate,
} from "@jarvis/core";
import type { OperationalLog } from "../observability/operational-log.js";

/** The one question this gate asks of storage. `PrismaIntegrationStateRepository` answers it. */
export interface StrictIntegrationStateReader {
  /** Throws on a storage error. Never returns "enabled" for a value it could not read. */
  enabledStrict(userId: string, integration: string): Promise<"enabled" | "disabled" | "corrupt">;
}

type GateAnswer = { allowed: true } | { allowed: false; reason: string };

export type IntegrationStateVerdict = "enabled" | "disabled" | "unavailable";

/**
 * The verdict on one integration for one user. A read that throws, and a value
 * that is corrupt, are the same verdict: "unavailable". Never throws.
 */
export async function integrationStateVerdict(
  reader: StrictIntegrationStateReader,
  userId: string,
  integration: string,
  log?: OperationalLog
): Promise<IntegrationStateVerdict> {
  let state: "enabled" | "disabled" | "corrupt";
  try {
    state = await reader.enabledStrict(userId, integration);
  } catch {
    // The error text is not logged: a driver message can carry connection detail.
    log?.warn("integration_state_unreadable", { integration, reason: "read_failed" });
    return "unavailable";
  }
  if (state === "corrupt") {
    log?.warn("integration_state_unreadable", { integration, reason: "corrupt" });
    return "unavailable";
  }
  return state;
}

export function createIntegrationStateToolGate(deps: {
  reader: StrictIntegrationStateReader;
  log?: OperationalLog;
}): ToolAccessGate {
  return {
    async check({ toolId, userId }): Promise<GateAnswer> {
      const kind = classifyToolForIntegrationState(toolId);
      // Management tools, tools that reach no switchable integration, and ids
      // this table does not know: not this gate's to refuse. (An unknown id is
      // caught by the coverage test, not guessed at here.)
      if (kind.kind !== "gated") return { allowed: true };

      const integration: IntegrationId = kind.integration;
      const verdict = await integrationStateVerdict(deps.reader, userId, integration, deps.log);
      if (verdict === "enabled") return { allowed: true };
      return {
        allowed: false,
        reason: verdict === "disabled" ? integrationDisabledReason(integration) : integrationStateUnavailableReason(integration),
      };
    },
  };
}

/**
 * Asks each gate in order and stops at the first refusal, so a later gate is
 * never asked about a call an earlier one already refused. A gate that throws
 * refuses — the executor's own catch would do the same, but with a sentence
 * about Organizations, which would be wrong here.
 */
export function composeToolAccessGates(gates: readonly ToolAccessGate[]): ToolAccessGate {
  return {
    async check(input): Promise<GateAnswer> {
      for (const gate of gates) {
        let answer: GateAnswer;
        try {
          answer = await gate.check(input);
        } catch {
          return { allowed: false, reason: "Access could not be verified, so nothing was done." };
        }
        if (!answer.allowed) return answer;
      }
      return { allowed: true };
    },
  };
}

/** Thrown by the strict reader for a value that is neither "enabled" nor "disabled". */
export class IntegrationStateUnreadableError extends Error {
  constructor() {
    super("integration state could not be read");
    this.name = "IntegrationStateUnreadableError";
  }
}

/**
 * The Google services' `IntegrationEnabledReader`, strict: true for enabled
 * (or no row), false for disabled, and a THROW for a corrupt value or a storage
 * failure. A service must treat a throw as a refusal; see `settleEnabled`.
 */
export function createStrictEnabledReader(reader: StrictIntegrationStateReader): {
  isEnabled(userId: string, integration: string): Promise<boolean>;
} {
  return {
    async isEnabled(userId, integration) {
      const state = await reader.enabledStrict(userId, integration);
      if (state === "corrupt") throw new IntegrationStateUnreadableError();
      return state === "enabled";
    },
  };
}

/** One service-side question, answered without ever throwing: a throw is "unavailable". */
export async function settleEnabled(
  reader: { isEnabled(userId: string, integration: string): Promise<boolean> },
  userId: string,
  integration: string
): Promise<IntegrationStateVerdict> {
  try {
    return (await reader.isEnabled(userId, integration)) ? "enabled" : "disabled";
  } catch {
    return "unavailable";
  }
}
