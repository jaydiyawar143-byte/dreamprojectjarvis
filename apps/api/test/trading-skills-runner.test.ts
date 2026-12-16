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
