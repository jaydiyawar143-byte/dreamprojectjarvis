import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";

const DB_PKG = resolve(process.cwd());
const CONFIG = "test/pg-guard-runtime/vitest.runtime.config.ts";
const SAFE_URL = "postgresql://jarvis_ci:jarvis_ci@127.0.0.1:5436/jarvis_ci?schema=public";
const SUITES = [
  "test/n8n-lifecycle-uee42b-pg.integration.test.ts",
  "test/n8n-lifecycle-version-uee42c-pg.integration.test.ts",
] as const;

type VitestJson = {
  success?: boolean;
  numTotalTestSuites?: number;
  numPassedTestSuites?: number;
  numFailedTestSuites?: number;
  numPendingTestSuites?: number;
  numTotalTests?: number;
  numPassedTests?: number;
  numFailedTests?: number;
  numPendingTests?: number;
  testResults?: Array<{
    status?: string;
    message?: string;
    assertionResults?: Array<{ status?: string; title?: string; failureMessages?: string[] }>;
  }>;
};

type MockReport = {
  mockLoaded: true;
  constructed: number;
  queryCalls: number;
  disconnectCalls: number;
  disconnectAfterQuery: boolean[];
};

type RawRun = ReturnType<typeof runSuiteRaw>;

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

export function parseMockReport(raw: string, reportFile: string): MockReport {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`Invalid mock report JSON: ${reportFile}`);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`Invalid mock report schema: ${reportFile}`);
  }
  const obj = parsed as Record<string, unknown>;
  if (obj.mockLoaded !== true) {
    throw new Error(`Missing mock-loaded marker: ${reportFile}`);
  }
  if (!isNonNegativeInteger(obj.constructed)) throw new Error(`Invalid mock report schema: constructed: ${reportFile}`);
  if (!isNonNegativeInteger(obj.queryCalls)) throw new Error(`Invalid mock report schema: queryCalls: ${reportFile}`);
  if (!isNonNegativeInteger(obj.disconnectCalls)) throw new Error(`Invalid mock report schema: disconnectCalls: ${reportFile}`);
  if (!Array.isArray(obj.disconnectAfterQuery) || !obj.disconnectAfterQuery.every((v) => typeof v === "boolean")) {
    throw new Error(`Invalid mock report schema: disconnectAfterQuery: ${reportFile}`);
  }
  return {
    mockLoaded: true,
    constructed: obj.constructed,
    queryCalls: obj.queryCalls,
    disconnectCalls: obj.disconnectCalls,
    disconnectAfterQuery: obj.disconnectAfterQuery as boolean[],
  };
}

function readMockReport(reportFile: string): MockReport {
  if (!existsSync(reportFile)) {
    throw new Error(`Missing mock report: ${reportFile}`);
  }
  const raw = readFileSync(reportFile, "utf8");
  return parseMockReport(raw, reportFile);
}

function runSuiteRaw(file: string, env: Record<string, string | undefined>) {
  const reportDir = mkdtempSync(join(tmpdir(), "jarvis-pg-guard-"));
  const reportFile = join(reportDir, "prisma-mock-report.json");
  try {
    const childEnv: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (v === undefined) continue;
      if (["DATABASE_URL", "JARVIS_REQUIRE_POSTGRES", "JARVIS_TEST_GUARD_MOCK_MODE", "JARVIS_TEST_GUARD_MOCK_REPORT"].includes(k)) continue;
      childEnv[k] = v;
    }
    for (const [k, v] of Object.entries(env)) {
      if (v !== undefined) childEnv[k] = v;
    }
    childEnv.JARVIS_TEST_GUARD_MOCK_REPORT = reportFile;

    const args = ["exec", "vitest", "run", file, "--reporter=json", "--config", CONFIG];
    const result =
      process.platform === "win32"
        ? spawnSync("cmd.exe", ["/d", "/s", "/c", "pnpm", ...args], {
            cwd: DB_PKG,
            env: childEnv,
            encoding: "utf8",
            timeout: 150_000,
            maxBuffer: 10 * 1024 * 1024,
          })
        : spawnSync("pnpm", args, {
            cwd: DB_PKG,
            env: childEnv,
            encoding: "utf8",
            timeout: 150_000,
            maxBuffer: 10 * 1024 * 1024,
          });

    const stdout = result.stdout ?? "";
    const stderr = result.stderr ?? "";
    const combined = `${stdout}\n${stderr}`;
    const jsonStart = stdout.indexOf("{");
    const jsonEnd = stdout.lastIndexOf("}");
    let json: VitestJson | null = null;
    if (jsonStart !== -1 && jsonEnd > jsonStart) {
      try { json = JSON.parse(stdout.slice(jsonStart, jsonEnd + 1)) as VitestJson; } catch { json = null; }
    }

    return { result, stdout, stderr, combined, json, reportDir, reportFile };
  } catch (err) {
    rmSync(reportDir, { recursive: true, force: true });
    throw err;
  }
}

function runSuite(file: string, env: Record<string, string | undefined>) {
  const run = runSuiteRaw(file, env);
  try {
    const mock = readMockReport(run.reportFile);
    return { ...run, mock };
  } finally {
    rmSync(run.reportDir, { recursive: true, force: true });
  }
}

function expectNoRealNetwork(combined: string) {
  expect(combined).not.toContain("P1001");
  expect(combined).not.toContain("Can't reach database server");
  expect(combined).not.toMatch(/ECONNREFUSED 127\.0\.0\.1:5436/i);
  expect(combined).not.toContain("JARVIS_TEST_UNEXPECTED_PRISMA_USE");
}

describe("runtime harness report integrity", () => {
  it("missing report fails", () => {
    const dir = mkdtempSync(join(tmpdir(), "jarvis-pg-guard-missing-"));
    const reportFile = join(dir, "missing.json");
    try {
      expect(() => readMockReport(reportFile)).toThrow(/Missing mock report/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("malformed report fails", () => {
    expect(() => parseMockReport("{not json", "report.json")).toThrow(/Invalid mock report JSON/);
  });

  it("invalid report schema fails", () => {
    const valid = { mockLoaded: true, constructed: 0, queryCalls: 0, disconnectCalls: 0, disconnectAfterQuery: [] as boolean[] };
    const cases: Array<[unknown, RegExp]> = [
      [{ ...valid, constructed: -1 }, /constructed/],
      [{ ...valid, queryCalls: 1.5 }, /queryCalls/],
      [{ ...valid, disconnectCalls: "0" }, /disconnectCalls/],
      [{ ...valid, disconnectAfterQuery: [true, "false"] }, /disconnectAfterQuery/],
      [{ ...valid, disconnectAfterQuery: {} }, /disconnectAfterQuery/],
      [[], /Invalid mock report schema/],
      [null, /Invalid mock report schema/],
    ];
    for (const [bad, pattern] of cases) {
      expect(() => parseMockReport(JSON.stringify(bad), "report.json")).toThrow(pattern);
    }
  });

  it("missing mock-loaded marker fails", () => {
    const noMarker = { constructed: 0, queryCalls: 0, disconnectCalls: 0, disconnectAfterQuery: [] };
    expect(() => parseMockReport(JSON.stringify(noMarker), "report.json")).toThrow(/Missing mock-loaded marker/);
    expect(() => parseMockReport(JSON.stringify({ ...noMarker, mockLoaded: false }), "report.json")).toThrow(/Missing mock-loaded marker/);
  });
});

describe.each(SUITES)("runtime guard behavior: %s", (file) => {
  it("no opt-in: reported skipped; no Prisma client construction or connectivity probe", () => {
    const run = runSuite(file, { DATABASE_URL: SAFE_URL });
    expect(run.result.status).toBe(0);
    expect(run.json).not.toBeNull();
    expect(run.json?.success).toBe(true);
    expect(run.json?.numFailedTests ?? 0).toBe(0);
    expect(run.json?.numFailedTestSuites ?? 0).toBe(0);
    expect(run.json?.numPendingTests ?? 0).toBeGreaterThan(0);
    expect(run.json?.numPassedTests ?? 0).toBe(0);
    const assertionStatuses = (run.json?.testResults ?? []).flatMap((r) => r.assertionResults ?? []).map((a) => a.status);
    expect(assertionStatuses.every((s) => s === "skipped" || s === "todo")).toBe(true);
    expect(run.mock).toEqual({ mockLoaded: true, constructed: 0, queryCalls: 0, disconnectCalls: 0, disconnectAfterQuery: [] });
    expect(run.combined).not.toContain("JARVIS_TEST_CONNECT_FAILED");
    expectNoRealNetwork(run.combined);
  }, 180_000);

  it("required + missing DATABASE_URL: reported failed, not skipped; no Prisma client/probe", () => {
    const run = runSuite(file, { JARVIS_REQUIRE_POSTGRES: "1" });
    expect(run.result.status).not.toBe(0);
    expect(run.json).not.toBeNull();
    expect(run.json?.success).toBe(false);
    expect(run.json?.numFailedTestSuites ?? 0).toBeGreaterThan(0);
    expect(run.json?.numPendingTests ?? 0).toBe(0);
    expect(run.json?.numPassedTests ?? 0).toBe(0);
    expect(run.combined).toContain("DATABASE_URL_MISSING");
    expect(run.combined).toContain("Nothing was connected to");
    expect(run.mock).toEqual({ mockLoaded: true, constructed: 0, queryCalls: 0, disconnectCalls: 0, disconnectAfterQuery: [] });
    expectNoRealNetwork(run.combined);
  }, 180_000);

  it("required + unsafe DATABASE_URL: reported failed, not skipped; no Prisma client/probe; no secret leakage", () => {
    const run = runSuite(file, {
      JARVIS_REQUIRE_POSTGRES: "1",
      DATABASE_URL: "postgresql://admin:supersecret@db.example.com:5432/prod_db",
    });
    expect(run.result.status).not.toBe(0);
    expect(run.json).not.toBeNull();
    expect(run.json?.success).toBe(false);
    expect(run.json?.numFailedTestSuites ?? 0).toBeGreaterThan(0);
    expect(run.json?.numPendingTests ?? 0).toBe(0);
    expect(run.combined).toContain("HOST_NOT_LOOPBACK");
    expect(run.combined).not.toContain("supersecret");
    expect(run.combined).not.toContain("db.example.com");
    expect(run.combined).not.toContain("prod_db");
    expect(run.mock).toEqual({ mockLoaded: true, constructed: 0, queryCalls: 0, disconnectCalls: 0, disconnectAfterQuery: [] });
    expectNoRealNetwork(run.combined);
  }, 180_000);

  it("required + safe but unreachable database: reported failed, not skipped; mocked probe/disconnect observed; no real network", () => {
    const run = runSuite(file, {
      JARVIS_REQUIRE_POSTGRES: "1",
      DATABASE_URL: SAFE_URL,
      JARVIS_TEST_GUARD_MOCK_MODE: "unreachable",
    });
    expect(run.result.status).not.toBe(0);
    expect(run.json).not.toBeNull();
    expect(run.json?.success).toBe(false);
    expect(run.json?.numFailedTestSuites ?? 0).toBeGreaterThan(0);
    expect(run.json?.numPendingTests ?? 0).toBe(0);
    expect(run.combined).toContain("JARVIS_REQUIRE_POSTGRES=1 but the dedicated test database is not reachable");
    expect(run.mock).not.toBeNull();
    expect(run.mock?.constructed).toBe(1);
    expect(run.mock?.queryCalls).toBe(1);
    expect(run.mock?.disconnectCalls).toBeGreaterThanOrEqual(1);
    expect(run.mock?.disconnectAfterQuery[0]).toBe(true);
    expectNoRealNetwork(run.combined);
  }, 180_000);
});
