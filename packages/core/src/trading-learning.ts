/**
 * What `trading.analyze` can learn from its own history.
 *
 * Pure, no I/O. The input is the tool's own audit rows reduced to three facts —
 * which analysis was asked for, whether it worked, and when. Nothing a user
 * pasted or typed is read: a pasted CSV, a symbol or an argument never reaches
 * this module, so nothing here can repeat one.
 *
 * The output is advice. Each proposal carries `executed: false` and nothing in
 * JARVIS carries one out: a person edits a skill, a prompt is never rewritten
 * by a model, and no memory is written (AGENTS.md: "A recommendation is advice",
 * "One writer").
 */

/** One `trading.analyze` execution, reduced to what a review may look at. */
export interface TradingRunFact {
  /** The analysis asked for: an action word, or `run:<skill>`. Never free text. */
  analysis: string;
  ok: boolean;
  at: Date;
}

/** An analysis needs this many runs before its failure rate says anything. */
export const LEARNING_MIN_RUNS = 5;
/** Failing at least this share of runs is worth a proposal. */
export const LEARNING_FAILURE_RATE = 0.3;
/** The window a review looks back over. */
export const LEARNING_WINDOW_DAYS = 30;
/** A review reads at most this many rows; a longer history is reported as truncated. */
export const LEARNING_MAX_ROWS = 500;

export type LearningStrength = "strong" | "weak";

export interface TradingSkillProposal {
  /** The analysis the numbers are about. */
  analysis: string;
  runs: number;
  failures: number;
  /** failures / runs, two decimals. */
  failureRate: number;
  strength: LearningStrength;
  /** A fixed sentence over the figures. It quotes nothing a user said. */
  finding: string;
  /** A fixed sentence naming where a person should look. */
  suggestion: string;
  /** Always false: a proposal is advice, and nothing here applies one. */
  executed: false;
}

export interface TradingLearningReview {
  windowDays: number;
  runsConsidered: number;
  /** True when the history was longer than the rows read. */
  truncated: boolean;
  proposals: TradingSkillProposal[];
  /** Why there is nothing to propose, when that is so. */
  note?: string;
}

/** An action word or `run:<skill>`; anything else is not kept. */
const ANALYSIS_NAME = /^(?:run:)?[a-z0-9]+(?:[-_][a-z0-9]+)*$/;

/** The analysis a stored parameter set asked for, or null when it cannot be named safely. */
export function analysisOf(parameters: Record<string, unknown> | undefined): string | null {
  const action = String(parameters?.action ?? "").trim().toLowerCase();
  if (action === "run") {
    const skill = String(parameters?.skill ?? "").trim().toLowerCase();
    return skill.length <= 40 && ANALYSIS_NAME.test(skill) ? `run:${skill}` : null;
  }
  // `skill:command` and `skill.command` are named by their skill alone. Free text is not a name.
  const named = /^([a-z0-9]+(?:[-_][a-z0-9]+)*)(?:\s*[:/.]\s*[a-z-]+)?$/.exec(action);
  const name = named?.[1] ?? "";
  return name.length > 0 && name.length <= 40 ? name : null;
}

const round2 = (value: number): number => Math.round(value * 100) / 100;

/**
 * Which analyses fail often enough to be worth a person's attention.
 *
 * Needs `LEARNING_MIN_RUNS` runs and a failure rate of at least
 * `LEARNING_FAILURE_RATE`. With fewer runs nothing is proposed — a small sample
 * is not evidence, and a review that guessed would be worse than none.
 */
export function reviewTradingRuns(
  runs: readonly TradingRunFact[],
  options: { now?: Date; truncated?: boolean } = {}
): TradingLearningReview {
  const now = options.now ?? new Date();
  const since = now.getTime() - LEARNING_WINDOW_DAYS * 24 * 60 * 60 * 1000;
  const inWindow = runs.filter((run) => run.at.getTime() >= since && run.at.getTime() <= now.getTime());

  const byAnalysis = new Map<string, { runs: number; failures: number }>();
  for (const run of inWindow) {
    const entry = byAnalysis.get(run.analysis) ?? { runs: 0, failures: 0 };
    entry.runs += 1;
    if (!run.ok) entry.failures += 1;
    byAnalysis.set(run.analysis, entry);
  }

  const proposals: TradingSkillProposal[] = [];
  for (const [analysis, { runs: count, failures }] of byAnalysis) {
    if (count < LEARNING_MIN_RUNS) continue;
    const rate = failures / count;
    if (rate < LEARNING_FAILURE_RATE) continue;
    const percent = Math.round(rate * 100);
    proposals.push({
      analysis,
      runs: count,
      failures,
      failureRate: round2(rate),
      strength: rate >= 0.5 ? "strong" : "weak",
      finding: `${analysis} failed ${failures} of ${count} times in the last ${LEARNING_WINDOW_DAYS} days (${percent}%).`,
      suggestion: analysis.startsWith("run:")
        ? "Read that skill's SKILL.md and its calculator's error messages, and check whether the way it is called matches its commands."
        : "Check how the tool's description names this action and what inputs it needs, and whether the data it asks for is usually missing.",
      executed: false,
    });
  }
  proposals.sort((a, b) => b.failureRate - a.failureRate || b.runs - a.runs || a.analysis.localeCompare(b.analysis));

  const truncated = options.truncated ?? false;
  const review: TradingLearningReview = {
    windowDays: LEARNING_WINDOW_DAYS,
    runsConsidered: inWindow.length,
    truncated,
    proposals,
  };
  if (proposals.length === 0) {
    review.note =
      inWindow.length === 0
        ? "There are no trading analyses in the last 30 days to learn from."
        : `No analysis has failed often enough to propose a change (it takes ${LEARNING_MIN_RUNS} runs and a ${Math.round(LEARNING_FAILURE_RATE * 100)}% failure rate).`;
  }
  return review;
}
