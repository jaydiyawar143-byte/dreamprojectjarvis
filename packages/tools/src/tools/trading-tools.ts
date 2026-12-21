// Indian cash-equity analysis. READ_ONLY: nothing here places an order.
// The price history client is injected; this package performs no HTTP.
import {
  TRADE_BROKERS,
  LEARNING_MAX_ROWS,
  positionSize,
  reviewTradingRuns,
  riskReward,
  technicalSnapshot,
  tradeCharges,
  type Candle,
  type TradeBroker,
  type TradingRunFact,
} from "@jarvis/core";
import type { ToolContext, ToolResult } from "@jarvis/core";
import { BaseTool } from "../base-tool.js";

export interface PriceHistoryPort {
  /** Daily candles, oldest first. `data` is null with a `reason` when unavailable. */
  daily(
    symbol: string,
    exchange: "NSE" | "BSE"
  ): Promise<{ data: Candle[] | null; source: string; reason?: string }>;
}

/**
 * The caller's own earlier `trading.analyze` runs, reduced to which analysis, whether
 * it worked and when. Read-only. `null` when the history cannot be read.
 */
export interface TradingLearningPort {
  recentRuns(
    userId: string,
    since: Date,
    limit: number
  ): Promise<{ runs: TradingRunFact[]; truncated: boolean } | null>;
}

/** One Indian IPO as an IPO data provider lists it. Numbers are null when not announced. */
export interface IpoListing {
  name: string;
  symbol: string | null;
  /** "mainboard" or "sme". */
  issueType: "mainboard" | "sme";
  status: string;
  industry: string | null;
  /** Issue size in crore rupees. */
  issueSizeCr: number | null;
  priceBandLow: number | null;
  priceBandHigh: number | null;
  /** YYYY-MM-DD. */
  openDate: string | null;
  closeDate: string | null;
  /** Times subscribed overall, as the provider reports it. */
  subscriptionTimes: number | null;
}

export type IpoStatus = "open" | "upcoming" | "closed" | "listed";
export const IPO_STATUSES: readonly IpoStatus[] = ["open", "upcoming", "closed", "listed"];

/** Current and upcoming IPOs. `data` is null with a `reason` when the source cannot answer. */
export interface IpoCalendarPort {
  list(query: {
    statuses: readonly IpoStatus[];
    issueType?: "mainboard" | "sme";
  }): Promise<{ data: IpoListing[] | null; source: string; asOf: string; reason?: string }>;
}

export interface TradingSkillsPort {
  list(): Array<{ name: string; calculator: boolean }>;
  /** A skill's written instructions, or null when there is no such skill. */
  guide(skill: string): string | null;
  run(input: {
    skill: string;
    args: string[];
    data: string;
    symbols: string[];
    exchange: "NSE" | "BSE";
  }): Promise<{ ok: boolean; output: string }>;
}

/** Splits a command line into arguments; quotes keep spaces together. No shell is involved. */
export function splitArgs(text: string): string[] {
  return [...text.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map((m) => m[1] ?? m[2] ?? m[3]!);
}

/**
 * The common calculator commands. A planned task gets one tool call, so it
 * cannot read a guide first: what to run has to be visible here.
 * [skill, command, arguments]
 */
export const TRADING_COMMANDS: ReadonlyArray<readonly [string, string, string]> = [
  ["stock-screener", "presets", "list the built-in stock screens"],
  ["stock-screener", "run", "--csv data.csv --preset NAME"],
  ["portfolio-review", "review", "data.csv"],
  ["portfolio-review", "risk", "data.csv --prices-dir prices (symbols = holdings and NIFTY)"],
  ["portfolio-review", "rebalance", "data.csv"],
  ["market-regime", "status", "--csv NIFTY.csv (symbols=NIFTY)"],
  ["technical-analysis", "summary", "--csv SYMBOL.csv (symbols=SYMBOL); also levels, divergence, fib, mtf"],
  ["breakout-planner", "check", "--csv SYMBOL.csv (symbols=SYMBOL)"],
  ["momentum-scanner", "scan", "--csv-dir prices (symbols = the stocks and NIFTY)"],
  ["backtest-lab", "run", "--csv SYMBOL.csv --strategy sma-cross (symbols=SYMBOL)"],
  ["fno-options-analysis", "expiries", "NIFTY"],
  ["fno-options-analysis", "lots", "lot sizes"],
  ["fno-options-analysis", "greeks", "--spot N --strike N --type CE --iv N --days N"],
  ["fno-options-analysis", "chain", "data.csv"],
  ["indian-tax-for-traders", "estimate", "--salary N --stcg N --ltcg N --fno N --intraday N"],
  ["event-calendar", "week", "this week's market events; also next"],
  ["position-sizing", "trail", "--entry N --stop N --highest-close N"],
  ["position-sizing", "kelly", "--win-rate N --avg-win N --avg-loss N"],
];

const COMMAND_HELP = TRADING_COMMANDS.map(([skill, command, args]) => `${skill}: ${command} ${args}`).join("; ");

/**
 * One-word actions, one per command above. A model picks these reliably, where
 * it drops or misplaces the parts of `run`; the server writes the arguments.
 */
const SHORTCUTS: Readonly<Record<string, readonly [skill: string, command: string]>> = {
  stock_screens: ["stock-screener", "presets"],
  screen_stocks: ["stock-screener", "run"],
  portfolio_review: ["portfolio-review", "review"],
  portfolio_risk: ["portfolio-review", "risk"],
  portfolio_rebalance: ["portfolio-review", "rebalance"],
  market_regime: ["market-regime", "status"],
  technical_summary: ["technical-analysis", "summary"],
  breakout: ["breakout-planner", "check"],
  momentum: ["momentum-scanner", "scan"],
  backtest: ["backtest-lab", "run"],
  expiries: ["fno-options-analysis", "expiries"],
  lot_sizes: ["fno-options-analysis", "lots"],
  greeks: ["fno-options-analysis", "greeks"],
  option_chain: ["fno-options-analysis", "chain"],
  tax_estimate: ["indian-tax-for-traders", "estimate"],
  market_events: ["event-calendar", "week"],
  trailing_stop: ["position-sizing", "trail"],
  kelly: ["position-sizing", "kelly"],
  fibonacci: ["technical-analysis", "fib"],
  pair_trading: ["pair-trading", "test"],
  sector_rotation: ["sector-rotation", "rotation"],
  pe_valuation: ["market-valuation", "pe"],
  market_breadth: ["market-breadth", "status"],
  fii_dii: ["fii-dii-flows", "cash"],
  discipline_check: ["trading-discipline", "breaker"],
  discipline_review: ["trading-discipline", "review"],
  trade_gate: ["trading-discipline", "gate"],
  results_reaction: ["results-season", "score"],
  thesis_card: ["thesis-tracker", "hypothesis"],
};

/** What a model sends for the IPO list. `ipo-analysis` alone has no script, so it means the list too. */
const IPO_ACTIONS = new Set(["ipo_list", "ipo-list", "ipos", "ipo", "upcoming_ipos", "new_ipos", "ipo_calendar", "ipo-analysis"]);

/** NSE sector indices the price source has history for. */
const SECTOR_INDICES = [
  "NIFTYBANK", "NIFTYIT", "NIFTYAUTO", "NIFTYPHARMA", "NIFTYFMCG", "NIFTYMETAL",
  "NIFTYREALTY", "NIFTYENERGY", "NIFTYPSUBANK", "NIFTYINFRA",
] as const;

/** Commands that only work on a file the user has to supply, and what to ask for. */
const NEEDS_DATA: Readonly<Record<string, string>> = {
  "market-valuation pe":
    "PE valuation needs index P/E history, which I cannot fetch. Download 'P/E, P/B & Div Yield' from " +
    "niftyindices.com (Historical Data) and paste the CSV rows.",
  "market-breadth status":
    "Market breadth needs daily advances and declines, which I cannot fetch. Paste a CSV with date, " +
    "advances and declines from NSE.",
  "fii-dii-flows cash":
    "FII/DII analysis needs the flow figures, which I cannot fetch. Paste the CSV from NSE's " +
    "'FII/FPI & DII trading activity' report.",
  "trading-discipline breaker":
    "A discipline check needs your trade journal, which I do not have. Paste the rows as CSV with " +
    "date,symbol,side,entry,exit,stop,qty,charges, and tell me your trading capital in rupees. " +
    "Or use the pre-trade check: give entry, stop, target, quantity and capital.",
  "trading-discipline review":
    "A discipline review needs your trade journal. Paste the rows as CSV with " +
    "date,symbol,side,entry,exit,stop,qty,charges.",
};

/**
 * One action per built-in screen. Given `screen_stocks` and a `preset`
 * parameter, the model sends the CSV and leaves the preset out.
 */
const SCREEN_ACTIONS: Readonly<Record<string, string>> = Object.fromEntries(
  ["canslim-india", "value-dividend", "dividend-growth-pullback", "garp", "quality-compounder"].map((preset) => [
    `screen_${preset.replace(/-/g, "_")}`,
    preset,
  ])
);

/** Every one-word action the model is offered. `screen_stocks` is still accepted, not offered. */
const OFFERED_ACTIONS: readonly string[] = [
  ...Object.keys(SHORTCUTS).filter((name) => name !== "screen_stocks"),
  ...Object.keys(SCREEN_ACTIONS),
];

/** `highest_close`, `highestClose` and `highest-close` are the same parameter. */
const flagName = (key: string): string =>
  key.replace(/([a-z])([A-Z])/g, "$1-$2").replace(/_/g, "-").toLowerCase();

const symbolList = (params: Record<string, unknown>): string[] =>
  String(params.symbols || params.symbol || "")
    .split(",")
    .map((s) => s.replace(/\s/g, "").toUpperCase())
    .filter(Boolean);

/** `--flag value` for each named parameter present. A value is one plain token or it is left out. */
function flags(params: Record<string, unknown>, names: readonly string[]): string[] {
  const given = new Map(Object.entries(params).map(([key, value]) => [flagName(key), value]));
  return names.flatMap((name) => {
    const raw = given.get(name);
    if (typeof raw !== "string" && typeof raw !== "number") return [];
    const value = String(raw).replace(/[,₹%]/g, "").trim();
    return /^-?[A-Za-z0-9.]+(?:-[A-Za-z0-9.]+)*$/.test(value) ? [`--${name}`, value] : [];
  });
}

/** The first column named like a ticker, from a pasted holdings CSV. */
function holdingSymbols(data: unknown): string[] {
  const [header = "", ...rows] = String(data ?? "").trim().split(/\r?\n/);
  const column = header.split(",").findIndex((h) => /^\s*(symbol|ticker|instrument)\s*$/i.test(h));
  if (column < 0) return [];
  return [...new Set(rows.map((row) => (row.split(",")[column] ?? "").trim().toUpperCase()))].filter((s) =>
    /^[A-Z0-9&-]{1,20}$/.test(s)
  );
}

/** What to ask for when a command's own figures are missing; never a guess. */
function missingInput(key: string, params: Record<string, unknown>): string | null {
  const has = (name: string) => Number.isFinite(toNumber(params[name]));
  if (key === "trading-discipline breaker" && !has("capital")) {
    return "I need your trading capital in rupees to check the loss limits.";
  }
  if (key === "trading-discipline gate" && !has("entry")) {
    return "For the pre-trade check give me at least the entry price, and ideally stop, target, quantity and capital.";
  }
  if (key === "results-season score" && (!params.date || !params.timing || !symbolList(params).length)) {
    return "To measure the results reaction I need the stock, the results date and when it was announced " +
      "(pre-market, post-market or the time, e.g. 15:30).";
  }
  return null;
}

/** What follows a command that was named with nothing after it, and the prices it needs. */
function defaultArguments(
  skill: string,
  command: string,
  params: Record<string, unknown>
): { args: string[]; symbols?: string[] } {
  const listed = symbolList(params);
  const first = listed[0];
  const withIndex = (symbols: string[]) => [...new Set([...symbols, "NIFTY"])];
  switch (`${skill} ${command}`) {
    case "stock-screener run":
      return { args: ["--csv", "data.csv", ...flags(params, ["preset"])] };
    case "portfolio-review review":
    case "portfolio-review rebalance":
    case "fno-options-analysis chain":
      return { args: ["data.csv"] };
    case "portfolio-review risk":
      return { args: ["data.csv", "--prices-dir", "prices"], symbols: withIndex(holdingSymbols(params.data)) };
    case "market-regime status": {
      const index = first ?? "NIFTY";
      return { args: ["--csv", `${index}.csv`], symbols: [index] };
    }
    case "technical-analysis summary":
    case "breakout-planner check":
      return first ? { args: ["--csv", `${first}.csv`], symbols: [first] } : { args: [] };
    case "backtest-lab run": {
      if (!first) return { args: [] };
      const strategy = flags(params, ["strategy"]);
      return { args: ["--csv", `${first}.csv`, ...(strategy.length ? strategy : ["--strategy", "sma-cross"])], symbols: [first] };
    }
    case "momentum-scanner scan":
      return { args: ["--csv-dir", "prices"], symbols: withIndex(listed) };
    case "fno-options-analysis expiries":
      return { args: [first ?? "NIFTY"] };
    case "fno-options-analysis greeks":
      return { args: flags(params, ["spot", "strike", "type", "iv", "days", "expiry", "lot-size"]) };
    case "indian-tax-for-traders estimate":
      return { args: flags(params, ["salary", "other-income", "dividends", "fno", "intraday", "stcg", "ltcg", "regime"]) };
    case "position-sizing trail":
      return { args: flags(params, ["entry", "stop", "highest-close", "atr", "side"]) };
    case "position-sizing kelly":
      return { args: flags(params, ["win-rate", "avg-win", "avg-loss"]) };
    case "technical-analysis fib": {
      const trend = flags(params, ["trend"]);
      const levels = flags(params, ["high", "low"]);
      if (levels.length === 4) return { args: [...levels, ...(trend.length ? trend : ["--trend", "up"])] };
      return first ? { args: ["--csv", `${first}.csv`, ...trend], symbols: [first] } : { args: [] };
    }
    case "pair-trading test":
      return listed.length === 2
        ? { args: [...listed, "--csv-dir", "prices"], symbols: listed }
        : { args: [] };
    case "sector-rotation rotation":
      return { args: ["--csv-dir", "prices"], symbols: withIndex([...SECTOR_INDICES]) };
    case "market-valuation pe":
    case "fii-dii-flows cash":
      return { args: ["--csv", "data.csv"] };
    case "market-breadth status":
      return { args: ["--ad-csv", "data.csv"] };
    case "trading-discipline breaker":
      return { args: ["data.csv", ...flags(params, ["capital"])] };
    case "trading-discipline review":
      return { args: ["data.csv"] };
    case "trading-discipline gate": {
      const qty = flags({ qty: params.quantity }, ["qty"]);
      const minutes = flags({ "minutes-since-last-loss": params.minutesSinceLastLoss }, ["minutes-since-last-loss"]);
      return { args: [...flags(params, ["entry", "stop", "target", "capital", "side"]), ...qty, ...minutes] };
    }
    case "results-season score":
      return first
        ? { args: ["--csv", `${first}.csv`, ...flags(params, ["date", "timing"])], symbols: [first] }
        : { args: [] };
    case "thesis-tracker hypothesis":
      return { args: [...flags(params, ["symbol", "margin"]), ...flags({ "expected-win-rate": params.winRate }, ["expected-win-rate"])] };
    default:
      return { args: [] };
  }
}

/** The command meant by a call that names a skill and nothing else. */
function impliedCommand(skill: string, params: Record<string, unknown>): string | undefined {
  const keys = new Set(Object.keys(params).map(flagName));
  if (skill === "stock-screener") return params.data ? "run" : "presets";
  if (skill === "portfolio-review") return "review";
  if (skill === "position-sizing") {
    if (keys.has("highest-close")) return "trail";
    if (keys.has("win-rate")) return "kelly";
    return undefined;
  }
  const known = TRADING_COMMANDS.filter(([name]) => name === skill);
  return known.length === 1 ? known[0]![1] : undefined;
}

/**
 * Turns what a model sends — a one-word action, `skill:command` or
 * `skill.command` in `action`, a skill name alone, a command without its
 * arguments — into a complete `run`. Arguments written out in full are kept.
 */
/** A CSV pasted into the chat box on one line, rows split by `;`, as real rows. */
function withCsvRows(input: Record<string, unknown>): Record<string, unknown> {
  const data = typeof input.data === "string" ? input.data.trim() : "";
  if (!data.includes(";") || data.includes("\n")) return input;
  return { ...input, data: data.split(";").map((row) => row.trim()).filter(Boolean).join("\n") };
}

export function normalizeTradingParams(params: Record<string, unknown>): Record<string, unknown> {
  const action = String(params.action ?? "").trim().toLowerCase();
  if (Object.hasOwn(SCREEN_ACTIONS, action)) {
    return normalizeTradingParams({ ...params, action: "screen_stocks", preset: SCREEN_ACTIONS[action] });
  }
  let skill: string;
  let command: string | undefined;

  const shortcut = Object.hasOwn(SHORTCUTS, action) ? SHORTCUTS[action] : undefined;
  const combined = /^([a-z0-9]+(?:-[a-z0-9]+)+)(?:\s*[:/. ]\s*([a-z-]+))?$/.exec(action);
  if (shortcut) {
    [skill, command] = shortcut;
  } else if (combined) {
    skill = combined[1]!;
    command = combined[2];
  } else if (action === "run") {
    skill = String(params.skill ?? "").trim().toLowerCase();
  } else {
    return { ...params, action };
  }

  const tokens = splitArgs(String(params.args ?? ""));
  if (!command) {
    const named = tokens[0] && !tokens[0].startsWith("-") ? tokens[0] : undefined;
    command = named ?? impliedCommand(skill, params);
  }
  if (!command) return { ...params, action: "run", skill, args: tokens.join(" ") };

  const rest = tokens[0] === command ? tokens.slice(1) : tokens;
  // Levels, pairs and sector lists are built here even when a model wrote its own arguments.
  const ownArguments = ["technical-analysis fib", "pair-trading test", "sector-rotation rotation", "trading-discipline gate", "results-season score", "thesis-tracker hypothesis"].includes(
    `${skill} ${command}`
  );
  if (rest.length > 0 && !ownArguments) {
    return { ...params, action: "run", skill, args: tokens[0] === command ? String(params.args).trim() : `${command} ${String(params.args).trim()}` };
  }

  const filled = defaultArguments(skill, command, params);
  return {
    ...params,
    action: "run",
    skill,
    args: [command, ...filled.args].join(" "),
    ...(filled.symbols ? { symbols: filled.symbols.join(",") } : {}),
  };
}

const toNumber = (value: unknown): number =>
  typeof value === "number" ? value : typeof value === "string" ? Number(value.replace(/[,₹\s]/g, "")) : NaN;

const optional = (description: string, name: string, type = "number") => ({
  name,
  type,
  description,
  required: false,
});

/**
 * One tool with an `action`, not four tools: the general assistant has room for
 * only one more definition inside the model's per-request tool budget.
 */
export class TradingAnalysisTool extends BaseTool {
  constructor(
    private readonly history: PriceHistoryPort,
    private readonly skills?: TradingSkillsPort,
    private readonly learning?: TradingLearningPort,
    private readonly ipos?: IpoCalendarPort
  ) {
    super(
      "trading.analyze",
      "Trading Analysis",
      "Indian stock market analysis on NSE/BSE. It never places orders. Always use this instead of " +
        "answering from memory or calculating yourself. Set 'action' to ONE of the words below and give the " +
        "parameters in brackets. " +
        "'technical' [symbol] = quick daily trend, moving averages, RSI, ATR, MACD; state the as-of date and " +
        "that the latest candle may be incomplete. " +
        "'technical_summary' [symbol] = support and resistance levels, or a full technical summary. " +
        "'breakout' [symbol] = is a stock breaking out. " +
        "'momentum' [symbols, all of them in one call] = which stocks have the most momentum. " +
        "'backtest' [symbol] = backtest a moving-average crossover strategy. " +
        "'market_regime' [symbol, default NIFTY] = market trend and regime. " +
        "'ipo_list' [status = open, upcoming, closed or listed, several comma-separated; default open and upcoming; " +
        "issueType = mainboard or sme] = new, current and upcoming IPOs with price band, dates, issue size and " +
        "subscription. Use it for every question about new or upcoming IPOs; never list IPOs from memory. " +
        "Then the ipo-analysis guide explains how to judge one. " +
        "'market_events' = this week's and upcoming market events: RBI, inflation, expiries, results. " +
        "'fibonacci' [high, low, trend up or down; or symbol] = Fibonacci levels; never work them out yourself. " +
        "'pair_trading' [symbols, exactly two] = test a pair trade between two stocks. " +
        "'sector_rotation' = which sectors are strong or weak. " +
        "'pe_valuation' [data] = is the market expensive on P/E. " +
        "'market_breadth' [data] = advances against declines. " +
        "'fii_dii' [data] = FII and DII buying and selling. " +
        "'discipline_check' [data = trade journal CSV, capital] = may I keep trading today: loss limits and losing streak. " +
        "'discipline_review' [data = trade journal CSV] = coaching from past trades and mistakes. " +
        "'trade_gate' [entry, stop, target, quantity, capital, minutesSinceLastLoss] = pre-trade checklist; use it for " +
        "revenge trading or an impulsive entry. " +
        "'results_reaction' [symbol, date, timing] = how a stock reacted to its quarterly results; date and timing " +
        "(pre-market, post-market or HH:MM) must come from the user. " +
        "'thesis_card' [symbol, winRate, margin] = a falsifiable thesis card with its kill criteria. It cannot save or track a thesis. " +
        "'expiries' [symbol] = next F&O expiry dates. " +
        "'lot_sizes' = F&O lot sizes. " +
        "'greeks' [spot, strike, type CE or PE, iv, days] = option greeks. " +
        "'option_chain' [data] = analyse a pasted option chain: PCR, max pain, OI walls. " +
        "'stock_screens' = show the built-in stock screens. " +
        "'screen_canslim_india', 'screen_value_dividend', 'screen_dividend_growth_pullback', 'screen_garp', " +
        "'screen_quality_compounder' [data] = run that built-in screen on a pasted companies CSV. " +
        "'portfolio_review' [data] = review pasted holdings. " +
        "'portfolio_risk' [data] = how risky pasted holdings are; needs no stop-loss. " +
        "'portfolio_rebalance' [data] = what to buy or sell to rebalance pasted holdings. " +
        "'tax_estimate' [salary, stcg, ltcg, fno, intraday, in rupees] = income tax with trading income. " +
        "'trailing_stop' [entry, stop, highestClose] = where to trail the stop on an open trade. " +
        "'kelly' [winRate, avgWin, avgLoss] = how much to risk per trade by the Kelly formula. " +
        "'position_size' [capital, riskPct, entry, stop] = how many shares for a NEW trade. In the answer, give " +
        "riskBudget (riskPct of capital) and riskAmount (estimated loss at the stop, costs included) as two " +
        "different figures, and repeat the explanation. " +
        "'risk_reward' [entry, stop, target]. " +
        "'learning_review' = which of the user's earlier analyses keep failing, with advice on what to look at. " +
        "It reads only their own run history, changes nothing, and every proposal is advice for a person. " +
        "'charges' [segment, buy, sell, quantity, broker] = brokerage, taxes and net profit for delivery or " +
        "intraday, not futures or options; state the rates date. " +
        "When the user pasted CSV rows, always pass them unchanged in 'data'. Never invent a value the user " +
        "did not give; ask for it. " +
        "For anything not listed: 'run' [skill, args], 'guide' [skill] for a skill's commands, 'skills' only " +
        "when the user asks which skills exist. This is analysis, not investment advice.",
      "research",
      [
        { name: "action", type: "string", description: `technical, ipo_list, position_size, risk_reward, charges, learning_review, ${OFFERED_ACTIONS.join(", ")}, skills, guide or run`, required: true },
        optional("ipo_list: open, upcoming, closed or listed; comma-separated for several", "status", "string"),
        optional("ipo_list: mainboard or sme", "issueType", "string"),
        optional("NSE symbol such as RELIANCE, or NIFTY, BANKNIFTY, SENSEX", "symbol", "string"),
        optional("'NSE' (default) or 'BSE'", "exchange", "string"),
        optional("Trading capital in rupees", "capital"),
        optional("Percent of capital to risk on the trade, e.g. 1", "riskPct"),
        optional("Most of the capital one stock may take, percent. Default 20", "maxAllocationPct"),
        optional("Entry price per share", "entry"),
        optional("Stop-loss price per share", "stop"),
        optional("Target price per share", "target"),
        optional("'delivery' or 'intraday'", "segment", "string"),
        optional("Buy price per share", "buy"),
        optional("Sell price per share", "sell"),
        optional("Number of shares", "quantity"),
        optional(`One of ${TRADE_BROKERS.join(", ")}`, "broker", "string"),
        optional("Skill name for guide or run, e.g. portfolio-review", "skill", "string"),
        optional("run: the command and its arguments, e.g. presets, or review data.csv. File names only, no paths", "args", "string"),
        optional("CSV rows the user pasted, unchanged and with the header line", "data", "string"),
        optional("greeks: spot price", "spot"),
        optional("greeks: strike price", "strike"),
        optional("greeks: CE or PE", "type", "string"),
        optional("greeks: implied volatility in percent", "iv"),
        optional("greeks: calendar days to expiry", "days"),
        optional("tax_estimate: yearly salary in rupees", "salary"),
        optional("tax_estimate: short-term capital gains in rupees", "stcg"),
        optional("tax_estimate: long-term capital gains in rupees", "ltcg"),
        optional("tax_estimate: F&O profit in rupees", "fno"),
        optional("tax_estimate: intraday profit in rupees", "intraday"),
        optional("trailing_stop: highest closing price since entry", "highestClose"),
        optional("fibonacci: swing high", "high"),
        optional("fibonacci: swing low", "low"),
        optional("fibonacci: up or down", "trend", "string"),
        optional("kelly or thesis_card: win rate in percent", "winRate"),
        optional("results_reaction: results date, YYYY-MM-DD", "date", "string"),
        optional("results_reaction: pre-market, market-hours, post-market or HH:MM", "timing", "string"),
        optional("trade_gate: minutes since the last losing trade", "minutesSinceLastLoss"),
        optional("thesis_card: acceptable error on the win rate, percentage points", "margin"),
        optional("kelly: average winning trade in rupees", "avgWin"),
        optional("kelly: average losing trade in rupees", "avgLoss"),
        optional(
          "run: comma-separated symbols; daily prices are saved as SYMBOL.csv and in the folder prices",
          "symbols",
          "string"
        ),
      ],
      false,
      ["read"],
      "READ_ONLY",
      "1.0.0",
      true
    );
  }

  async execute(input: Record<string, unknown>, context: ToolContext): Promise<ToolResult> {
    if (IPO_ACTIONS.has(String(input.action ?? "").trim().toLowerCase())) {
      try {
        return await this.ipoList(input);
      } catch (error) {
        return this.failure(error instanceof Error ? error.message : "The IPO list could not be read.");
      }
    }
    const params = normalizeTradingParams(withCsvRows(input));
    const action = String(params.action ?? "").toLowerCase();
    const exchange = String(params.exchange || "NSE").toUpperCase();
    if (exchange !== "NSE" && exchange !== "BSE") return this.failure("exchange must be NSE or BSE.");
    try {
      if (action === "technical") return await this.technical(params, exchange);
      if (action === "position_size") {
        return this.done(
          positionSize({
            capital: toNumber(params.capital),
            riskPct: toNumber(params.riskPct),
            entry: toNumber(params.entry),
            stop: toNumber(params.stop),
            ...(params.maxAllocationPct === undefined
              ? {}
              : { maxAllocationPct: toNumber(params.maxAllocationPct) }),
          })
        );
      }
      if (action === "risk_reward") {
        return this.done(
          riskReward({
            entry: toNumber(params.entry),
            stop: toNumber(params.stop),
            target: toNumber(params.target),
          })
        );
      }
      if (action === "charges") {
        const segment = String(params.segment ?? "").toLowerCase();
        const broker = String(params.broker ?? "").toLowerCase().replace(/\s/g, "") as TradeBroker;
        if (segment !== "delivery" && segment !== "intraday") {
          return this.failure("segment must be 'delivery' or 'intraday'.");
        }
        if (!TRADE_BROKERS.includes(broker)) {
          return this.failure(`broker must be one of ${TRADE_BROKERS.join(", ")}.`);
        }
        return this.done(
          tradeCharges({
            segment,
            broker,
            exchange,
            buy: toNumber(params.buy),
            sell: toNumber(params.sell),
            quantity: toNumber(params.quantity),
          })
        );
      }
      if (action === "learning_review") return await this.learningReview(context);
      if (action === "skills" || action === "guide" || action === "run") {
        return await this.skill(action, params, exchange);
      }
      return this.failure("action must be technical, ipo_list, position_size, risk_reward, charges, skills, guide or run.");
    } catch (error) {
      return this.failure(error instanceof Error ? error.message : "The calculation failed.");
    }
  }

  /** Current and upcoming IPOs from the configured provider. Never a list from memory. */
  private async ipoList(params: Record<string, unknown>): Promise<ToolResult> {
    if (!this.ipos) return this.failure("The IPO list is not available here.");
    const asked = String(params.status ?? "")
      .toLowerCase()
      .split(/[\s,]+/)
      .map((s) => (s === "current" || s === "live" ? "open" : s === "new" ? "upcoming" : s))
      .filter(Boolean);
    const unknown = asked.filter((s) => !IPO_STATUSES.includes(s as IpoStatus));
    if (unknown.length) return this.failure(`status must be one of ${IPO_STATUSES.join(", ")}.`);
    const statuses: IpoStatus[] = asked.length
      ? [...new Set(asked as IpoStatus[])]
      : ["open", "upcoming"];
    const kind = String(params.issueType ?? params.issue_type ?? "").trim().toLowerCase();
    const issueType = kind === "sme" ? "sme" : kind === "mainboard" || kind === "regular" ? "mainboard" : undefined;
    if (kind && kind !== "all" && kind !== "both" && !issueType) return this.failure("issueType must be mainboard or sme.");
    const result = await this.ipos.list({ statuses, ...(issueType ? { issueType } : {}) });
    // A normal reply, not a failure: a failed call shows only "Data retrieval failed." in chat.
    if (!result.data) {
      return this.done(
        {
          available: false,
          reason: result.reason ?? "The IPO list could not be read.",
          instruction: "Tell the user this reason plainly. Do not list IPOs from memory.",
        },
        result.source
      );
    }
    return this.done(
      {
        available: true,
        statuses,
        ...(issueType ? { issueType } : {}),
        asOf: result.asOf,
        count: result.data.length,
        ipos: result.data,
        notes:
          "Price band 0 or null means not announced yet. subscriptionTimes is overall times subscribed. " +
          "State the as-of time and source. SME IPOs are high risk. This is information, not advice to apply.",
      },
      result.source
    );
  }

  /** Reads the caller's own history; the review itself is a pure function in core. */
  private async learningReview(context: ToolContext): Promise<ToolResult> {
    if (!this.learning) return this.failure("The trading review is not available here.");
    const since = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    const history = await this.learning.recentRuns(context.userId, since, LEARNING_MAX_ROWS);
    // Never a review of nothing: an unreadable history is not an empty one.
    if (!history) return this.failure("Your earlier analyses could not be read, so there is nothing to review.");
    return this.done(reviewTradingRuns(history.runs, { truncated: history.truncated }));
  }

  private done(result: object, source?: string): ToolResult {
    return this.success({ ...result }, { ...(source ? { source } : {}), readOnly: true });
  }

  private async skill(
    action: "skills" | "guide" | "run",
    params: Record<string, unknown>,
    exchange: "NSE" | "BSE"
  ): Promise<ToolResult> {
    if (!this.skills) return this.failure("The trading skills are not installed.");
    if (action === "skills") {
      return this.done({
        skills: this.skills.list(),
        commands: COMMAND_HELP,
        next: "If the user asked to see or run something, call 'run' now instead of listing skills.",
      });
    }
    const skill = String(params.skill ?? "").trim().toLowerCase();
    if (action === "guide") {
      const guide = this.skills.guide(skill);
      return guide ? this.done({ skill, guide }) : this.failure("No such skill. Use the 'skills' action.");
    }
    const needs = NEEDS_DATA[`${skill} ${splitArgs(String(params.args ?? ""))[0] ?? ""}`];
    // A normal reply, not a failure: a failed call shows only "Data retrieval failed." in chat.
    if (needs && !String(params.data ?? "").trim()) return this.done({ skill, output: needs });
    const lacking = missingInput(`${skill} ${splitArgs(String(params.args ?? ""))[0] ?? ""}`, params);
    if (lacking) return this.done({ skill, output: lacking });
    const symbols = String(params.symbols ?? "")
      .split(",")
      .map((s) => s.trim().toUpperCase())
      .filter(Boolean);
    const result = await this.skills.run({
      skill,
      args: splitArgs(String(params.args ?? "")),
      data: String(params.data ?? ""),
      symbols,
      exchange,
    });
    return result.ok ? this.done({ skill, output: result.output }) : this.failure(result.output);
  }

  private async technical(params: Record<string, unknown>, exchange: "NSE" | "BSE"): Promise<ToolResult> {
    const symbol = String(params.symbol ?? "").trim().toUpperCase().replace(/\s/g, "");
    if (!/^[A-Z0-9&-]{1,20}$/.test(symbol)) return this.failure("Name one NSE or BSE symbol, e.g. RELIANCE.");
    const result = await this.history.daily(symbol, exchange);
    if (!result.data) return this.failure(result.reason ?? `No price history for ${symbol}.`);
    return this.done({ symbol, exchange, ...technicalSnapshot(result.data) }, result.source);
  }
}

export function createTradingTools(
  history: PriceHistoryPort,
  skills?: TradingSkillsPort,
  learning?: TradingLearningPort,
  ipos?: IpoCalendarPort
): BaseTool[] {
  return [new TradingAnalysisTool(history, skills, learning, ipos)];
}
