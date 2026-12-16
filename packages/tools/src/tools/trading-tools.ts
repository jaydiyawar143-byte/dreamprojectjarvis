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
  constructor(private readonly history: PriceHistoryPort) {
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
        "that the latest candle may be incomplete; for 'charges', state the rates date. This is analysis, " +
        "not investment advice.",
      "research",
      [
        { name: "action", type: "string", description: "technical, position_size, risk_reward or charges", required: true },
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
      return this.failure("action must be technical, position_size, risk_reward or charges.");
    } catch (error) {
      return this.failure(error instanceof Error ? error.message : "The calculation failed.");
    }
  }

  private done(result: object, source?: string): ToolResult {
    return this.success({ ...result }, { ...(source ? { source } : {}), readOnly: true });
  }

  private async technical(params: Record<string, unknown>, exchange: "NSE" | "BSE"): Promise<ToolResult> {
    const symbol = String(params.symbol ?? "").trim().toUpperCase().replace(/\s/g, "");
    if (!/^[A-Z0-9&-]{1,20}$/.test(symbol)) return this.failure("Name one NSE or BSE symbol, e.g. RELIANCE.");
    const result = await this.history.daily(symbol, exchange);
    if (!result.data) return this.failure(result.reason ?? `No price history for ${symbol}.`);
    return this.done({ symbol, exchange, ...technicalSnapshot(result.data) }, result.source);
  }
}

export function createTradingTools(history: PriceHistoryPort): BaseTool[] {
  return [new TradingAnalysisTool(history)];
}
