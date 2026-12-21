import { execFileSync } from "node:child_process";
import { TradingAnalysisTool, TRADING_COMMANDS } from "@jarvis/tools";
import { describe, expect, it } from "vitest";
import { createTradingSkillsRunner } from "../src/services/providers/trading-skills-runner.js";

const candles = Array.from({ length: 300 }, (_, i) => ({
  date: new Date(Date.UTC(2025, 0, 1 + i)).toISOString().slice(0, 10),
  open: 100 + i / 4,
  high: 103 + i / 4,
  low: 98 + i / 4,
  close: 101 + i / 4,
  volume: 100000,
}));
const runner = createTradingSkillsRunner({ daily: async () => ({ data: candles, source: "test" }) });
const base = { data: "", symbols: [] as string[], exchange: "NSE" as const };
const hasPython = (() => {
  try {
    execFileSync("python3", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

describe("trading skills runner", () => {
  it("lists the vendored skills without the broker one", () => {
    const names = runner.list().map((s) => s.name);
    expect(names).toContain("portfolio-review");
    expect(names).not.toContain("broker-integration");
    expect(runner.guide("stock-screener")).toContain("#");
    expect(runner.guide("../..")).toBeNull();
  });

  it("refuses paths and unknown skills", async () => {
    for (const args of [["--csv", "/etc/passwd"], ["--out=../x"], ["~root"]]) {
      expect((await runner.run({ ...base, skill: "technical-analysis", args })).ok).toBe(false);
    }
    expect((await runner.run({ ...base, skill: "broker-integration", args: [] })).ok).toBe(false);
  });

  it.runIf(hasPython)("starts every calculator", async () => {
    for (const { name, calculator } of runner.list()) {
      if (!calculator) continue;
      const got = await runner.run({ ...base, skill: name, args: ["--help"] });
      expect(got, name).toMatchObject({ ok: true });
    }
  }, 60000);

  it.runIf(hasPython)("runs the calls the model got wrong in the live chat", async () => {
    const tool = new TradingAnalysisTool({ daily: async () => ({ data: candles, source: "test" }) }, runner);
    for (const params of [
      { action: "fno-options-analysis:expiries", symbol: "NIFTY" },
      { action: "expiries" },
      { action: "stock_screens" },
      { action: "market_regime" },
    ]) {
      const got = await tool.execute(params, {} as never);
      expect(got.success, `${params.action}: ${got.error}`).toBe(true);
    }
  }, 60000);

  it.runIf(hasPython)("runs levels, pairs and sectors, and asks for data it cannot fetch", async () => {
    // Each symbol gets its own series: a pair of identical ones has no spread to test.
    const history = {
      daily: async (symbol: string) => ({
        data: candles.map((c, i) => {
          const wave = Math.sin(i / (3 + (symbol.length % 7))) * symbol.length;
          return { ...c, open: c.open + wave, high: c.high + wave, low: c.low + wave, close: c.close + wave };
        }),
        source: "test",
      }),
    };
    const runner = createTradingSkillsRunner(history);
    const tool = new TradingAnalysisTool(history, runner);
    const fib = await tool.execute({ action: "fibonacci", high: 26000, low: 23000, trend: "up" }, {} as never);
    expect(fib.success, fib.error).toBe(true);
    expect(JSON.stringify(fib.data)).toMatch(/25,?292/);

    for (const params of [{ action: "pair_trading", symbols: "HDFCBANK,ICICIBANK" }, { action: "sector_rotation" }]) {
      const got = await tool.execute(params, {} as never);
      expect(got.success, `${params.action}: ${got.error}`).toBe(true);
    }
    for (const action of ["pe_valuation", "market_breadth", "fii_dii"]) {
      const got = await tool.execute({ action }, {} as never);
      // A successful reply, so chat shows the request instead of a generic error.
      expect(got.success).toBe(true);
      expect(JSON.stringify(got.data)).toMatch(/paste/i);
    }
    const flows = await tool.execute(
      { action: "fii_dii", data: "date,category,buy,sell\n2026-12-14,FII,12000,13500\n2026-12-14,DII,11000,9800" },
      {} as never
    );
    expect(flows.success, flows.error).toBe(true);
    const oneLine = await tool.execute(
      { action: "fii_dii", data: "date,category,buy,sell ; 2026-12-14,FII,12000,13500 ; 2026-12-14,DII,11000,9800" },
      {} as never
    );
    expect(oneLine.success, oneLine.error).toBe(true);
  }, 60000);

  it.runIf(hasPython)("accepts every command the tool description names", async () => {
    for (const [skill, command] of TRADING_COMMANDS) {
      const got = await runner.run({ ...base, skill, args: [command, "--help"] });
      expect(got, `${skill} ${command}`).toMatchObject({ ok: true });
    }
  }, 60000);

  it.runIf(hasPython)("runs the commands that need only fetched prices or nothing", async () => {
    const examples: Array<[string, string[], string[]]> = [
      ["stock-screener", ["presets"], []],
      ["fno-options-analysis", ["expiries", "NIFTY"], []],
      ["fno-options-analysis", ["lots"], []],
      ["event-calendar", ["week"], []],
      ["market-regime", ["status", "--csv", "NIFTY.csv"], ["NIFTY"]],
      ["breakout-planner", ["check", "--csv", "TCS.csv"], ["TCS"]],
      ["momentum-scanner", ["scan", "--csv-dir", "prices"], ["TCS", "NIFTY"]],
      ["backtest-lab", ["run", "--csv", "TCS.csv", "--strategy", "sma-cross"], ["TCS"]],
    ];
    for (const [skill, args, symbols] of examples) {
      const got = await runner.run({ ...base, skill, args, symbols });
      expect(got.ok, `${skill}: ${got.output}`).toBe(true);
    }
  }, 60000);

  it.runIf(hasPython)("runs discipline, results and thesis checks, and asks for what is missing", async () => {
    const tool = new TradingAnalysisTool({ daily: async () => ({ data: candles, source: "test" }) }, runner);
    const text = (got: { data?: unknown }) => JSON.stringify(got.data);

    // A message with no figures gets a question, as a normal reply.
    for (const [params, ask] of [
      [{ action: "discipline_check" }, /journal/i],
      [{ action: "discipline_check", data: "date,symbol,side,entry,exit,stop,qty,charges\n2026-12-21,INFY,long,1500,1480,1480,10,20" }, /capital/i],
      [{ action: "trade_gate" }, /entry/i],
      [{ action: "results_reaction", symbol: "TCS" }, /results date/i],
    ] as const) {
      const got = await tool.execute({ ...params }, {} as never);
      expect(got.success, `${params.action}: ${got.error}`).toBe(true);
      expect(text(got), params.action).toMatch(ask);
    }

    const journal = [
      "date,symbol,side,entry,exit,stop,qty,charges",
      "2026-12-21,INFY,long,1500,1480,1480,10,20",
      "2026-12-21,TCS,long,3400,3380,3380,5,20",
      "2026-12-21,SBIN,long,800,790,790,20,20",
    ].join("\n");
    for (const params of [
      { action: "discipline_check", data: journal, capital: 500000, asOf: "2026-12-21" },
      { action: "discipline_review", data: journal },
      { action: "trade_gate", entry: 1450, stop: 1410, target: 1550, quantity: 120, capital: 500000, minutesSinceLastLoss: 10 },
      { action: "thesis_card", symbol: "HDFCBANK", winRate: 45, margin: 10 },
    ]) {
      const got = await tool.execute(params, {} as never);
      expect(got.success, `${params.action}: ${got.error}`).toBe(true);
      expect(text(got)).not.toMatch(/"error"/i);
    }
    const last = candles.at(-5)!.date;
    const reaction = await tool.execute(
      { action: "results_reaction", symbol: "TCS", date: last, timing: "post-market" },
      {} as never
    );
    expect(reaction.success, reaction.error).toBe(true);
  }, 60000);

  it.runIf(hasPython)("runs a calculator on fetched prices", async () => {
    const got = await runner.run({
      ...base,
      skill: "technical-analysis",
      symbols: ["TCS"],
      args: ["summary", "--csv", "TCS.csv"],
    });
    expect(got.ok, got.output).toBe(true);
  });
});
