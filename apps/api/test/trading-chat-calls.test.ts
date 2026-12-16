// Every call here that is marked "live" is what the model actually sent to
// trading.analyze for an ordinary Hinglish chat message, copied from the API log.
import { normalizeTradingParams, TradingAnalysisTool, TRADING_COMMANDS, type TradingSkillsPort } from "@jarvis/tools";
import { describe, expect, it } from "vitest";

const holdings = "symbol,quantity,avg_price,ltp\nTCS,10,3500,4100\nINFY,20,1450,1600\nHDFCBANK,15,1500,1700";
const chain = "strike,ce_oi,ce_ltp,pe_oi,pe_ltp\n25500,120000,310,340000,95";

const cases: Array<[string, Record<string, unknown>, { skill: string; args: string; symbols?: string }]> = [
  // live
  [
    "tax: dotted action, flags as parameters",
    { action: "indian-tax-for-traders.estimate", salary: 1500000, stcg: 200000 },
    { skill: "indian-tax-for-traders", args: "estimate --salary 1500000 --stcg 200000" },
  ],
  [
    "greeks: flags as parameters",
    { action: "fno-options-analysis: greeks", iv: 12, days: 6, spot: 25666, type: "CE", strike: 25700 },
    { skill: "fno-options-analysis", args: "greeks --spot 25666 --strike 25700 --type CE --iv 12 --days 6" },
  ],
  [
    "chain: data without the file name",
    { action: "fno-options-analysis:chain", data: chain },
    { skill: "fno-options-analysis", args: "chain data.csv" },
  ],
  [
    "portfolio review: skill name alone",
    { action: "portfolio-review", data: holdings },
    { skill: "portfolio-review", args: "review data.csv" },
  ],
  [
    "momentum: skill name alone, symbols given",
    { action: "momentum-scanner", symbols: "TCS" },
    { skill: "momentum-scanner", args: "scan --csv-dir prices", symbols: "TCS,NIFTY" },
  ],
  [
    "backtest: command without its arguments",
    { action: "backtest-lab: run", symbol: "RELIANCE" },
    { skill: "backtest-lab", args: "run --csv RELIANCE.csv --strategy sma-cross", symbols: "RELIANCE" },
  ],
  [
    "trailing stop: skill name alone, flags as parameters",
    { action: "position-sizing", stop: 470, entry: 500, "highest-close": 580 },
    { skill: "position-sizing", args: "trail --entry 500 --stop 470 --highest-close 580" },
  ],
  [
    "lots",
    { action: "fno-options-analysis:lots", symbol: "NIFTY" },
    { skill: "fno-options-analysis", args: "lots" },
  ],
  // the one-word actions
  ["screen_stocks", { action: "screen_stocks", data: chain, preset: "garp" }, { skill: "stock-screener", args: "run --csv data.csv --preset garp" }],
  ["portfolio_review", { action: "portfolio_review", data: holdings }, { skill: "portfolio-review", args: "review data.csv" }],
  ["portfolio_risk", { action: "portfolio_risk", data: holdings }, { skill: "portfolio-review", args: "risk data.csv --prices-dir prices", symbols: "TCS,INFY,HDFCBANK,NIFTY" }],
  ["portfolio_rebalance", { action: "portfolio_rebalance", data: holdings }, { skill: "portfolio-review", args: "rebalance data.csv" }],
  ["technical_summary", { action: "technical_summary", symbol: "tcs" }, { skill: "technical-analysis", args: "summary --csv TCS.csv", symbols: "TCS" }],
  ["breakout", { action: "breakout", symbol: "INFY" }, { skill: "breakout-planner", args: "check --csv INFY.csv", symbols: "INFY" }],
  ["momentum", { action: "momentum", symbols: "TCS, INFY, WIPRO" }, { skill: "momentum-scanner", args: "scan --csv-dir prices", symbols: "TCS,INFY,WIPRO,NIFTY" }],
  ["backtest", { action: "backtest", symbol: "RELIANCE" }, { skill: "backtest-lab", args: "run --csv RELIANCE.csv --strategy sma-cross", symbols: "RELIANCE" }],
  ["lot_sizes", { action: "lot_sizes" }, { skill: "fno-options-analysis", args: "lots" }],
  ["option_chain", { action: "option_chain", data: chain }, { skill: "fno-options-analysis", args: "chain data.csv" }],
  ["tax_estimate", { action: "tax_estimate", salary: "15,00,000", stcg: 200000 }, { skill: "indian-tax-for-traders", args: "estimate --salary 1500000 --stcg 200000" }],
  ["market_events", { action: "market_events" }, { skill: "event-calendar", args: "week" }],
  ["trailing_stop", { action: "trailing_stop", entry: 500, stop: 470, highestClose: 580 }, { skill: "position-sizing", args: "trail --entry 500 --stop 470 --highest-close 580" }],
  ["kelly", { action: "kelly", winRate: 55, avgWin: 6000, avgLoss: 4000 }, { skill: "position-sizing", args: "kelly --win-rate 55 --avg-win 6000 --avg-loss 4000" }],
];

describe("trading calls from chat", () => {
  it.each(cases)("%s", (_name, sent, expected) => {
    const got = normalizeTradingParams(sent);
    expect(got).toMatchObject({ action: "run", ...expected });
  });

  it("keeps arguments the model wrote out in full", () => {
    expect(
      normalizeTradingParams({ action: "run", skill: "backtest-lab", args: "run --csv TCS.csv --strategy rsi", symbols: "TCS" }),
    ).toMatchObject({ args: "run --csv TCS.csv --strategy rsi", symbols: "TCS" });
  });

  it("completes a run that names only the command", () => {
    expect(
      normalizeTradingParams({ action: "run", skill: "indian-tax-for-traders", args: "estimate", salary: 1500000 }),
    ).toMatchObject({ args: "estimate --salary 1500000" });
  });

  it("does not let a parameter value add arguments of its own", () => {
    const got = normalizeTradingParams({ action: "tax_estimate", salary: 100, regime: "new --json --bf-stcl 9" });
    expect(got.args).toBe("estimate --salary 100");
  });

  it.each(["technical", "position_size", "risk_reward", "charges", "skills", "guide"])("leaves %s alone", (action) => {
    const sent = { action, symbol: "TCS", entry: 500, stop: 470 };
    expect(normalizeTradingParams(sent)).toEqual(sent);
  });

  it("tells the model a one-word action for every command it names", () => {
    const tool = new TradingAnalysisTool({ daily: async () => ({ data: null, source: "test" }) });
    const action = tool.parameters.find((p) => p.name === "action")!.description;
    for (const name of [
      "stock_screens", "portfolio_review", "portfolio_risk", "portfolio_rebalance", "market_regime",
      "technical_summary", "breakout", "momentum", "backtest", "expiries", "lot_sizes", "greeks", "option_chain",
      "tax_estimate", "market_events", "trailing_stop", "kelly",
    ]) {
      expect(action, name).toContain(name);
      expect(tool.description, name).toContain(`'${name}'`);
    }
    expect(TRADING_COMMANDS).toHaveLength(18);
  });

  // live: offered `screen_stocks` plus a `preset` parameter, the model sent the CSV and left
  // out the screen the user had named, so each built-in screen is its own action.
  it.each(["canslim-india", "value-dividend", "dividend-growth-pullback", "garp", "quality-compounder"])(
    "runs the %s screen from its own action",
    (preset) => {
      const action = `screen_${preset.replace(/-/g, "_")}`;
      expect(normalizeTradingParams({ action, data: chain })).toMatchObject({
        action: "run",
        skill: "stock-screener",
        args: `run --csv data.csv --preset ${preset}`,
      });
      const tool = new TradingAnalysisTool({ daily: async () => ({ data: null, source: "test" }) });
      expect(tool.parameters.find((p) => p.name === "action")!.description).toContain(action);
      expect(tool.description).toContain(`'${action}'`);
    },
  );

  it("hands the runner the completed call", async () => {
    const seen: unknown[] = [];
    const skills: TradingSkillsPort = {
      list: () => [],
      guide: () => null,
      run: async (input) => {
        seen.push(input);
        return { ok: true, output: "done" };
      },
    };
    const tool = new TradingAnalysisTool({ daily: async () => ({ data: null, source: "test" }) }, skills);
    const got = await tool.execute({ action: "indian-tax-for-traders.estimate", salary: 1500000, stcg: 200000 }, {} as never);
    expect(got.success).toBe(true);
    expect(seen).toEqual([
      { skill: "indian-tax-for-traders", args: ["estimate", "--salary", "1500000", "--stcg", "200000"], data: "", symbols: [], exchange: "NSE" },
    ]);
  });
});
