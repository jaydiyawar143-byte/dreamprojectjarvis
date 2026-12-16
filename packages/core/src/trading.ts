/**
 * Indian equity trading maths: charges, position size, risk-reward, indicators.
 *
 * Pure, no I/O. Adapted from Shubhamkumartrichy/claude-trading-skills-india
 * (MIT, Copyright (c) Shubham Kumar, commit b62336d).
 * Cash-equity only: delivery and intraday. F&O and MTF are not covered.
 */

/** Rates change. Every charge result carries this date. */
export const TRADING_RATES_AS_OF = "2026-10-31";

export type TradeSegment = "delivery" | "intraday";
export type TradeExchange = "NSE" | "BSE";
export type TradeBroker = "zerodha" | "groww" | "angelone" | "upstox" | "dhan";

interface Brokerage {
  pct?: number;
  cap?: number;
  min?: number;
  flat?: number;
}

const BROKERS: Record<TradeBroker, { delivery: Brokerage; intraday: Brokerage; dp: number }> = {
  zerodha: { delivery: { pct: 0 }, intraday: { pct: 0.0003, cap: 20 }, dp: 13 },
  groww: { delivery: { pct: 0.001, cap: 20, min: 5 }, intraday: { pct: 0.001, cap: 20, min: 5 }, dp: 20 },
  angelone: { delivery: { pct: 0.001, cap: 20, min: 5 }, intraday: { pct: 0.001, cap: 20, min: 5 }, dp: 20 },
  upstox: { delivery: { flat: 20 }, intraday: { pct: 0.001, cap: 20 }, dp: 20 },
  dhan: { delivery: { pct: 0 }, intraday: { pct: 0.0003, cap: 20 }, dp: 12.5 },
};

export const TRADE_BROKERS = Object.keys(BROKERS) as TradeBroker[];

function positive(name: string, value: number): void {
  if (!Number.isFinite(value) || value <= 0) throw new Error(`${name} must be a number above zero`);
}

function orderBrokerage(profile: Brokerage, value: number): number {
  let fee: number;
  if (profile.flat !== undefined) {
    fee = profile.flat;
  } else {
    fee = value * (profile.pct ?? 0);
    if (profile.cap !== undefined) fee = Math.min(fee, profile.cap);
    if (fee > 0 && profile.min !== undefined) fee = Math.max(fee, profile.min);
  }
  return Math.min(fee, value * 0.025);
}

export interface TradeChargesInput {
  segment: TradeSegment;
  buy: number;
  sell: number;
  quantity: number;
  broker: TradeBroker;
  exchange: TradeExchange;
}

export function tradeCharges(input: TradeChargesInput) {
  const { segment, buy, sell, quantity, broker, exchange } = input;
  positive("buy", buy);
  positive("sell", sell);
  positive("quantity", quantity);
  const profile = BROKERS[broker];
  const buyValue = buy * quantity;
  const sellValue = sell * quantity;
  const turnover = buyValue + sellValue;

  const brokerage = orderBrokerage(profile[segment], buyValue) + orderBrokerage(profile[segment], sellValue);
  const stt = segment === "delivery" ? turnover * 0.001 : sellValue * 0.00025;
  const exchangeFee = turnover * (exchange === "NSE" ? 0.0000307 : 0.0000375);
  const sebiFee = turnover * (10 / 1e7);
  const ipft = exchange === "NSE" ? turnover * (0.01 / 1e7) : 0;
  const stampDuty = buyValue * (segment === "delivery" ? 0.00015 : 0.00003);
  const gst = 0.18 * (brokerage + exchangeFee + sebiFee + ipft);
  const dpBase = segment !== "delivery" || (broker === "groww" && sellValue < 100) ? 0 : profile.dp;
  const dpCharges = dpBase * 1.18;
  const total = brokerage + stt + exchangeFee + sebiFee + ipft + stampDuty + gst + dpCharges;
  const gross = (sell - buy) * quantity;

  return {
    brokerage,
    stt,
    exchangeFee,
    sebiFee,
    ipft,
    stampDuty,
    gst,
    dpCharges,
    totalCharges: total,
    grossPnl: gross,
    netPnl: gross - total,
    ratesAsOf: TRADING_RATES_AS_OF,
  };
}

const paise = (value: number): number => Math.round(value * 100) / 100;

/** Round-trip cost assumed per share when sizing, as a percentage of entry. */
const ASSUMED_COST_PCT = 0.25;

export function positionSize(input: {
  capital: number;
  riskPct: number;
  entry: number;
  stop: number;
  maxAllocationPct?: number;
}) {
  const { capital, riskPct, entry, stop } = input;
  const maxAllocationPct = input.maxAllocationPct ?? 20;
  positive("capital", capital);
  positive("riskPct", riskPct);
  positive("entry", entry);
  positive("stop", stop);
  positive("maxAllocationPct", maxAllocationPct);
  if (riskPct > 100 || maxAllocationPct > 100) throw new Error("percentages cannot be above 100");
  const perShare = Math.abs(entry - stop);
  if (perShare === 0) throw new Error("stop must differ from entry");

  const cost = (entry * ASSUMED_COST_PCT) / 100;
  const riskBudget = (capital * riskPct) / 100;
  let quantity = Math.floor(riskBudget / (perShare + cost));
  const quantityByRisk = quantity;
  const cappedByAllocation = quantity * entry > (capital * maxAllocationPct) / 100;
  if (cappedByAllocation) quantity = Math.floor((capital * maxAllocationPct) / 100 / entry);

  return {
    side: stop < entry ? "long" : "short",
    quantity,
    positionValue: quantity * entry,
    riskBudget: paise(riskBudget),
    riskAmount: paise(quantity * (perShare + cost)),
    quantityByRisk,
    maxAllocationPct,
    explanation: cappedByAllocation
      ? `Risk alone allows ${quantityByRisk} shares; the ${maxAllocationPct}% per-stock limit reduces it to ${quantity}.`
      : `The quantity is set by the risk budget.`,
    stopDistancePct: (perShare / entry) * 100,
    cappedByAllocation,
    assumedCostPct: ASSUMED_COST_PCT,
  };
}

export function riskReward(input: { entry: number; stop: number; target: number }) {
  const { entry, stop, target } = input;
  positive("entry", entry);
  positive("stop", stop);
  positive("target", target);
  const risk = Math.abs(entry - stop);
  if (risk === 0) throw new Error("stop must differ from entry");
  const long = stop < entry;
  const reward = long ? target - entry : entry - target;
  if (reward <= 0) throw new Error("target must be on the opposite side of entry from the stop");
  const cost = (entry * ASSUMED_COST_PCT) / 100;
  const afterCosts = (reward - cost) / (risk + cost);
  return {
    side: long ? "long" : "short",
    ratio: reward / risk,
    ratioAfterCosts: afterCosts,
    breakevenWinRatePct: afterCosts > 0 ? 100 / (1 + afterCosts) : 100,
    assumedCostPct: ASSUMED_COST_PCT,
  };
}

export interface Candle {
  /** ISO date of the session. */
  date: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

function sma(values: number[], n: number): number | null {
  if (values.length < n) return null;
  return values.slice(-n).reduce((a, b) => a + b, 0) / n;
}

/** Seeded with a simple average, as the source implementation does. */
function emaSeries(values: number[], n: number): number[] {
  if (values.length < n) return [];
  const k = 2 / (n + 1);
  let previous = values.slice(0, n).reduce((a, b) => a + b, 0) / n;
  const out = [previous];
  for (const value of values.slice(n)) {
    previous = value * k + previous * (1 - k);
    out.push(previous);
  }
  return out;
}

/** Wilder's RSI. */
function rsi(closes: number[], n = 14): number | null {
  if (closes.length <= n) return null;
  const changes = closes.slice(1).map((c, i) => c - closes[i]!);
  const gains = changes.map((d) => Math.max(0, d));
  const losses = changes.map((d) => Math.max(0, -d));
  let gain = gains.slice(0, n).reduce((a, b) => a + b, 0) / n;
  let loss = losses.slice(0, n).reduce((a, b) => a + b, 0) / n;
  for (let i = n; i < changes.length; i++) {
    gain = (gain * (n - 1) + gains[i]!) / n;
    loss = (loss * (n - 1) + losses[i]!) / n;
  }
  if (loss === 0) return gain === 0 ? 50 : 100;
  return 100 - 100 / (1 + gain / loss);
}

/** Wilder's ATR. */
function atr(candles: Candle[], n = 14): number | null {
  if (candles.length < n) return null;
  const ranges = candles.map((c, i) => {
    const previous = i > 0 ? candles[i - 1]!.close : null;
    return previous === null
      ? c.high - c.low
      : Math.max(c.high - c.low, Math.abs(c.high - previous), Math.abs(c.low - previous));
  });
  let value = ranges.slice(0, n).reduce((a, b) => a + b, 0) / n;
  for (const range of ranges.slice(n)) value = (value * (n - 1) + range) / n;
  return value;
}

export function technicalSnapshot(candles: Candle[]) {
  if (candles.length < 30) throw new Error("at least 30 daily candles are needed");
  const closes = candles.map((c) => c.close);
  const last = candles[candles.length - 1]!;
  const ema12 = emaSeries(closes, 12);
  const ema26 = emaSeries(closes, 26);
  const macdLine = ema26.map((slow, i) => ema12[i + 14]! - slow);
  const signal = emaSeries(macdLine, 9).at(-1) ?? null;
  const macd = macdLine.at(-1) ?? null;
  const year = candles.slice(-252);
  const month = candles.slice(-20);
  const sma50 = sma(closes, 50);
  const sma200 = sma(closes, 200);

  let trend = "unclear";
  if (sma50 !== null && sma200 !== null) {
    if (last.close > sma50 && sma50 > sma200) trend = "uptrend";
    else if (last.close < sma50 && sma50 < sma200) trend = "downtrend";
    else trend = "mixed";
  }

  return {
    asOf: last.date,
    close: last.close,
    changePct: ((last.close - closes[closes.length - 2]!) / closes[closes.length - 2]!) * 100,
    trend,
    sma20: sma(closes, 20),
    sma50,
    sma200,
    ema20: emaSeries(closes, 20).at(-1) ?? null,
    rsi14: rsi(closes),
    atr14: atr(candles),
    macd,
    macdSignal: signal,
    high52w: Math.max(...year.map((c) => c.high)),
    low52w: Math.min(...year.map((c) => c.low)),
    high20d: Math.max(...month.map((c) => c.high)),
    low20d: Math.min(...month.map((c) => c.low)),
    candlesUsed: candles.length,
  };
}

/** An entry this far from the last close is treated as a mistake, not a plan. */
const WRONG_PRICE_GAP_PCT = 20;
/** An entry this far from the last close may wait a long time to be reached. */
const FAR_PRICE_GAP_PCT = 5;

export interface TradeIdeaInput {
  side: "buy" | "sell";
  entry: number;
  stop?: number;
  target?: number;
  quantity?: number;
}

export type TradeVerdict = "wrong_price" | "problems_found" | "incomplete" | "no_obvious_problem";

/**
 * Checks a trade the user proposes against daily prices. It finds faults in the
 * plan; it does not predict where the price will go.
 */
export function checkTradeIdea(candles: Candle[], idea: TradeIdeaInput) {
  const { side, entry, stop, target, quantity } = idea;
  positive("entry", entry);
  if (stop !== undefined) positive("stop", stop);
  if (target !== undefined) positive("target", target);
  if (quantity !== undefined) positive("quantity", quantity);

  const market = technicalSnapshot(candles);
  const priceGapPct = ((entry - market.close) / market.close) * 100;
  const base = {
    side,
    entry,
    lastClose: market.close,
    asOf: market.asOf,
    priceGapPct: paise(priceGapPct),
    trend: market.trend,
    rsi14: market.rsi14,
    atr14: market.atr14,
  };
  if (Math.abs(priceGapPct) > WRONG_PRICE_GAP_PCT) {
    return {
      ...base,
      verdict: "wrong_price" as TradeVerdict,
      concerns: [
        `The entry is ${paise(Math.abs(priceGapPct))}% ${priceGapPct < 0 ? "below" : "above"} the last close. ` +
          "The symbol or the price is probably wrong. Ask what was meant.",
      ],
      missing: [] as string[],
      lossAtStop: null,
      rewardToRisk: null,
    };
  }

  const concerns: string[] = [];
  const missing: string[] = [];
  const long = side === "buy";
  if (Math.abs(priceGapPct) > FAR_PRICE_GAP_PCT) {
    concerns.push(`The entry is ${paise(Math.abs(priceGapPct))}% away from the last close.`);
  }
  if (long && market.trend === "downtrend") concerns.push("This buys against a downtrend.");
  if (!long && market.trend === "uptrend") concerns.push("This sells against an uptrend.");
  if (market.rsi14 !== null && long && market.rsi14 >= 70) concerns.push("RSI is 70 or more: the share is stretched upward.");
  if (market.rsi14 !== null && !long && market.rsi14 <= 30) concerns.push("RSI is 30 or less: the share is stretched downward.");

  let lossAtStop: number | null = null;
  let rewardToRisk: number | null = null;
  const stopValid = stop !== undefined && (long ? stop < entry : stop > entry);
  if (stop === undefined) missing.push("stop-loss");
  else if (!stopValid) concerns.push(`The stop-loss must be ${long ? "below" : "above"} the entry for a ${side}.`);
  if (quantity === undefined) missing.push("quantity");

  if (stopValid) {
    const perShare = Math.abs(entry - stop);
    if (market.atr14 !== null && perShare < market.atr14) {
      concerns.push("The stop-loss is closer than one day's usual movement (ATR), so ordinary noise can hit it.");
    }
    if (quantity !== undefined) lossAtStop = paise(quantity * (perShare + (entry * ASSUMED_COST_PCT) / 100));
  }
  if (target === undefined) missing.push("target");
  else if (long ? target <= entry : target >= entry) {
    concerns.push(`The target must be ${long ? "above" : "below"} the entry for a ${side}.`);
  } else if (stopValid) {
    rewardToRisk = paise(riskReward({ entry, stop, target }).ratioAfterCosts);
    if (rewardToRisk < 1.5) concerns.push(`Reward is only ${rewardToRisk} times the risk after costs.`);
  }

  const verdict: TradeVerdict = concerns.length ? "problems_found" : missing.length ? "incomplete" : "no_obvious_problem";
  return { ...base, verdict, concerns, missing, lossAtStop, rewardToRisk };
}
