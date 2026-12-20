import { analysisOf, type IAuditRepository, type TradingRunFact } from "@jarvis/core";
import type { TradingLearningPort } from "@jarvis/tools";

/**
 * The caller's own `trading.analyze` runs, from the audit log, reduced to which
 * analysis was asked for, whether it worked and when.
 *
 * Only the action word and, for `run`, the skill name are taken from a row's
 * parameters. A pasted CSV, a symbol, an argument or an amount is never read
 * into the result, so nothing a user typed can come back out of a review.
 * Scoped by user id: another account's rows are never in the query.
 */
export function createTradingLearningPort(audit: Pick<IAuditRepository, "query">): TradingLearningPort {
  return {
    async recentRuns(userId, since, limit) {
      try {
        // One more than the limit, so a longer history is known to be longer.
        const rows = await audit.query({
          userId,
          toolId: "trading.analyze",
          startDate: since,
          limit: limit + 1,
        });
        const runs: TradingRunFact[] = [];
        for (const row of rows) {
          // Only a call that finished: a refusal or a request still waiting says nothing about the skill.
          if (row.action !== "tool.execute" || (row.result !== "success" && row.result !== "failure")) continue;
          const analysis = analysisOf(row.parameters);
          if (!analysis || analysis === "learning_review") continue;
          runs.push({ analysis, ok: row.result === "success", at: row.timestamp });
        }
        return { runs: runs.slice(0, limit), truncated: rows.length > limit };
      } catch {
        return null;
      }
    },
  };
}
