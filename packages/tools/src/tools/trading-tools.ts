// Indian cash-equity analysis. READ_ONLY: nothing here places an order.
// The price history client is injected; this package performs no HTTP.
import {
  TRADE_BROKERS,
  positionSize,
  riskReward,
  technicalSnapshot,
  tradeCharges,
  type Candle,
  type TradeBroker,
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
    private readonly skills?: TradingSkillsPort
  ) {
    super(
      "trading.analyze",
      "Trading Analysis",
      "Indian cash-equity analysis on NSE/BSE. It never places orders. Actions: " +
        "'technical' (symbol) = daily trend, moving averages, RSI, ATR, MACD, 52-week range; " +
        "'position_size' (capital, riskPct, entry, stop) = how many shares. In the answer, give riskBudget " +
        "(riskPct of capital) and riskAmount (estimated loss at the stop, costs included) as two different " +
        "figures, and repeat the explanation; " +
        "'risk_reward' (entry, stop, target); " +
        "'charges' (segment, buy, sell, quantity, broker) = brokerage, taxes and net profit for delivery " +
        "or intraday, not futures or options. Always use this instead of answering from memory or " +
        "calculating yourself, and ask for any missing value. For 'technical', state the as-of date and " +
        "that the latest candle may be incomplete; for 'charges', state the rates date. " +
        "For anything else (screener, portfolio, F&O and options, tax, market regime, FII/DII, sectors, " +
        "IPO, results, backtest, pairs, stop-loss and more): 'skills' lists them; 'guide' (skill) gives " +
        "the instructions and calculator commands, read it first; 'run' (skill, args, and data or symbols) " +
        "runs the calculator. This is analysis, not investment advice.",
      "research",
      [
        { name: "action", type: "string", description: "technical, position_size, risk_reward, charges, skills, guide or run", required: true },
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
        optional("run: calculator arguments, e.g. review data.csv. File names only, no paths", "args", "string"),
        optional("run: CSV text the user gave; the calculator reads it as data.csv", "data", "string"),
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

  async execute(params: Record<string, unknown>, _context: ToolContext): Promise<ToolResult> {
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
      if (action === "skills" || action === "guide" || action === "run") {
        return await this.skill(action, params, exchange);
      }
      return this.failure("action must be technical, position_size, risk_reward, charges, skills, guide or run.");
    } catch (error) {
      return this.failure(error instanceof Error ? error.message : "The calculation failed.");
    }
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
    if (action === "skills") return this.done({ skills: this.skills.list() });
    const skill = String(params.skill ?? "").trim().toLowerCase();
    if (action === "guide") {
      const guide = this.skills.guide(skill);
      return guide ? this.done({ skill, guide }) : this.failure("No such skill. Use the 'skills' action.");
    }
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

export function createTradingTools(history: PriceHistoryPort, skills?: TradingSkillsPort): BaseTool[] {
  return [new TradingAnalysisTool(history, skills)];
}
