// Runs the vendored trading calculators (apps/api/trading-skills).
//
// The arguments come from a model, so: only scripts in that folder can run, no
// shell is used, no argument may name a path, each run has its own temporary
// folder that is deleted afterwards, and the process gets no environment
// variables beyond PATH.
import { execFile } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { PriceHistoryPort, TradingSkillsPort } from "@jarvis/tools";

const run = promisify(execFile);
const ROOT = fileURLToPath(new URL("../../../trading-skills/skills", import.meta.url));
const NAME = /^[a-z0-9-]+$/;
const SYMBOL = /^[A-Z0-9&-]{1,20}$/;
const MAX_OUTPUT = 12000;
const MAX_GUIDE = 14000;
const MAX_SYMBOLS = 25;

const clip = (text: string, max: number): string =>
  text.length > max ? `${text.slice(0, max)}\n[...truncated]` : text;

const skillNames = (): string[] =>
  readdirSync(ROOT, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();

const scriptFor = (skill: string): string | null => {
  const folder = join(ROOT, skill, "scripts");
  if (!NAME.test(skill) || !existsSync(folder)) return null;
  const file = readdirSync(folder).find((name) => name.endsWith(".py"));
  return file ? join(folder, file) : null;
};

export function createTradingSkillsRunner(history: PriceHistoryPort): TradingSkillsPort {
  return {
    list() {
      return skillNames().map((name) => ({ name, calculator: scriptFor(name) !== null }));
    },

    guide(skill) {
      if (!NAME.test(skill) || !skillNames().includes(skill)) return null;
      return clip(readFileSync(join(ROOT, skill, "SKILL.md"), "utf8"), MAX_GUIDE);
    },

    async run({ skill, args, data, symbols, exchange }) {
      const script = scriptFor(skill);
      if (!script) return { ok: false, output: `'${skill}' has no calculator. Use the 'skills' action.` };
      if (args.some((arg) => /[/\\]|\.\.|^~|=~/.test(arg))) {
        return { ok: false, output: "Arguments cannot contain paths. Use file names such as data.csv." };
      }
      if (symbols.length > MAX_SYMBOLS || symbols.some((s) => !SYMBOL.test(s))) {
        return { ok: false, output: `Give at most ${MAX_SYMBOLS} NSE or BSE symbols.` };
      }

      const dir = await mkdtemp(join(tmpdir(), "trading-"));
      try {
        if (data) await writeFile(join(dir, "data.csv"), data, "utf8");
        if (symbols.length) await mkdir(join(dir, "prices"));
        for (const symbol of symbols) {
          const result = await history.daily(symbol, exchange);
          if (!result.data) return { ok: false, output: result.reason ?? `No price history for ${symbol}.` };
          const csv = [
            "date,open,high,low,close,volume",
            ...result.data.map((c) => `${c.date},${c.open},${c.high},${c.low},${c.close},${c.volume}`),
          ].join("\n");
          await writeFile(join(dir, `${symbol}.csv`), csv, "utf8");
          await writeFile(join(dir, "prices", `${symbol}.csv`), csv, "utf8");
        }
        const { stdout } = await run("python3", ["-I", "-B", script, ...args], {
          cwd: dir,
          env: { PATH: process.env.PATH ?? "" },
          timeout: 60000,
          maxBuffer: 4 * 1024 * 1024,
        });
        return { ok: true, output: clip(stdout, MAX_OUTPUT) };
      } catch (error) {
        const failed = error as { code?: unknown; stderr?: string; stdout?: string };
        if (failed.code === "ENOENT") return { ok: false, output: "Python is not installed on this server." };
        return { ok: false, output: clip(failed.stderr || failed.stdout || "The calculator failed.", 1500) };
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  };
}
