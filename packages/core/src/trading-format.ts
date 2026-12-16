// Plain-text rendering of a trading.analyze result, for replies that show a
// tool's output directly. Numbers are rounded here; the data keeps full precision.

const show = (value: unknown): string =>
  typeof value === "number" && Number.isFinite(value)
    ? value.toLocaleString("en-IN", { maximumFractionDigits: 2 })
    : "n/a";
const rs = (value: unknown): string => `₹${show(value)}`;

/** Returns null for anything that is not a recognised trading result. */
export function formatTradingResult(data: unknown): string | null {
  if (!data || typeof data !== "object") return null;
  const d = data as Record<string, unknown>;
  let lines: string[];
  if (typeof d.skill === "string" && typeof d.output === "string") {
    return d.output.slice(0, 4000);
  }
  if ("verdict" in d && Array.isArray(d.concerns) && Array.isArray(d.missing)) {
    const heading: Record<string, string> = {
      wrong_price: "The price or symbol looks wrong",
      problems_found: "Problems found in this plan",
      incomplete: "The plan is incomplete",
      no_obvious_problem: "No obvious fault in the plan",
    };
    lines = [
      `${String(d.symbol)} ${String(d.side)} at ${rs(d.entry)}: ${heading[String(d.verdict)] ?? String(d.verdict)}`,
      `• Last close: ${rs(d.lastClose)} on ${String(d.asOf)}, trend ${String(d.trend)}`,
      ...d.concerns.map((c) => `• ${String(c)}`),
      ...(typeof d.lossAtStop === "number" ? [`• Estimated loss at stop, costs included: ${rs(d.lossAtStop)}`] : []),
      ...(d.missing.length ? [`• Still needed: ${d.missing.join(", ")}`] : []),
      "This checks the plan. It cannot tell where the price will go.",
    ];
  } else if ("trend" in d && "asOf" in d) {
    lines = [
      `${String(d.symbol)} (${String(d.exchange)}), as of ${String(d.asOf)}`,
      `• Close: ${rs(d.close)} (${show(d.changePct)}%)`,
      `• Trend: ${String(d.trend)}`,
      `• Averages: SMA20 ${rs(d.sma20)}, SMA50 ${rs(d.sma50)}, SMA200 ${rs(d.sma200)}, EMA20 ${rs(d.ema20)}`,
      `• RSI(14): ${show(d.rsi14)}`,
      `• MACD: ${show(d.macd)}, signal ${show(d.macdSignal)}`,
      `• ATR(14): ${rs(d.atr14)}`,
      `• 20-day range: ${rs(d.low20d)} to ${rs(d.high20d)}`,
      `• 52-week range: ${rs(d.low52w)} to ${rs(d.high52w)}`,
      "The latest daily candle may be incomplete. Analysis only, not investment advice.",
    ];
  } else if ("quantityByRisk" in d) {
    lines = [
      `Position size: ${show(d.quantity)} shares (${String(d.side)})`,
      `• Position value: ${rs(d.positionValue)}`,
      `• Risk budget: ${rs(d.riskBudget)}`,
      `• Estimated loss at stop, costs included: ${rs(d.riskAmount)}`,
      `• ${String(d.explanation)}`,
    ];
  } else if ("ratioAfterCosts" in d) {
    lines = [
      `Risk-reward (${String(d.side)})`,
      `• Ratio: ${show(d.ratio)}, after costs ${show(d.ratioAfterCosts)}`,
      `• Break-even win rate: ${show(d.breakevenWinRatePct)}%`,
    ];
  } else if ("netPnl" in d && "totalCharges" in d) {
    lines = [
      "Trade charges",
      `• Gross P&L: ${rs(d.grossPnl)}`,
      `• Total charges: ${rs(d.totalCharges)}`,
      `• Net P&L: ${rs(d.netPnl)}`,
      `• Brokerage ${rs(d.brokerage)}, STT ${rs(d.stt)}, GST ${rs(d.gst)}, stamp duty ${rs(d.stampDuty)}, DP ${rs(d.dpCharges)}`,
      `Rates as of ${String(d.ratesAsOf)}.`,
    ];
  } else return null;
  return lines.join("\n");
}
