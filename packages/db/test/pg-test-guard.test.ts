import { describe, expect, it } from "vitest";
import {
  PG_TEST_ALLOWED_PORT,
  PG_TEST_DATABASE_URL_ENV,
  PG_TEST_REQUIRED_ENV,
  PgTestTargetError,
  assertSafePgTestTarget,
  evaluatePgTestTarget,
  isPgTestRequired,
} from "./helpers/pg-test-guard.js";

const CI_URL = "postgresql://jarvis_ci:jarvis_ci@127.0.0.1:5436/jarvis_ci?schema=public";
const SAFE = {
  [PG_TEST_REQUIRED_ENV]: "1",
  [PG_TEST_DATABASE_URL_ENV]: CI_URL,
} as NodeJS.ProcessEnv;

describe("pg-test-guard", () => {
  it("accepts the exact existing CI URL", () => {
    const decision = evaluatePgTestTarget({ env: SAFE });
    expect(decision).toEqual({
      kind: "run",
      databaseUrl: CI_URL,
      databaseName: "jarvis_ci",
      host: "127.0.0.1",
    });
  });

  it.each([
    ["localhost", "postgresql://jarvis_ci:jarvis_ci@localhost:5436/jarvis_ci?schema=public"],
    ["127.0.0.1", "postgresql://jarvis_ci:jarvis_ci@127.0.0.1:5436/jarvis_ci?schema=public"],
    ["::1", "postgresql://jarvis_ci:jarvis_ci@[::1]:5436/jarvis_ci?schema=public"],
  ])("accepts explicit loopback host %s on 5436", (_label, databaseUrl) => {
    const decision = evaluatePgTestTarget({
      env: { [PG_TEST_REQUIRED_ENV]: "1", [PG_TEST_DATABASE_URL_ENV]: databaseUrl },
    });
    expect(decision.kind).toBe("run");
    if (decision.kind === "run") {
      expect(decision.databaseUrl).toBe(databaseUrl);
      expect(decision.databaseName).toBe("jarvis_ci");
    }
  });

  it("accepts jarvis_test_* database names with safe characters", () => {
    const decision = evaluatePgTestTarget({
      env: {
        [PG_TEST_REQUIRED_ENV]: "1",
        [PG_TEST_DATABASE_URL_ENV]:
          "postgresql://jarvis_ci:jarvis_ci@127.0.0.1:5436/jarvis_test_uee42b_01?schema=public",
      },
    });
    expect(decision.kind).toBe("run");
    if (decision.kind === "run") expect(decision.databaseName).toBe("jarvis_test_uee42b_01");
  });

  it("skips without opt-in when DATABASE_URL is not explicitly set", () => {
    const decision = evaluatePgTestTarget({ env: {} });
    expect(decision).toEqual({
      kind: "skip",
      reason: "JARVIS_REQUIRE_POSTGRES!=1 and DATABASE_URL is not explicitly set.",
    });
  });

  it("skips without opt-in when DATABASE_URL env value is present but not explicitly supplied as argument", () => {
    const decision = evaluatePgTestTarget({
      env: { [PG_TEST_DATABASE_URL_ENV]: CI_URL },
    });
    expect(decision.kind).toBe("skip");
  });

  it("fails when opt-in is present but DATABASE_URL is missing", () => {
    const decision = evaluatePgTestTarget({ env: { [PG_TEST_REQUIRED_ENV]: "1" } });
    expect(decision.kind).toBe("fail");
    if (decision.kind === "fail") {
      expect(decision.reason).toContain("DATABASE_URL is required");
    }
  });

  it("fails when DATABASE_URL is explicitly provided as undefined in required mode", () => {
    const decision = evaluatePgTestTarget({
      env: { [PG_TEST_REQUIRED_ENV]: "1", [PG_TEST_DATABASE_URL_ENV]: CI_URL },
      databaseUrl: undefined,
    });
    expect(decision.kind).toBe("fail");
  });

  it("fails on malformed URL", () => {
    const decision = evaluatePgTestTarget({
      env: { [PG_TEST_REQUIRED_ENV]: "1", [PG_TEST_DATABASE_URL_ENV]: "not a url" },
    });
    expect(decision.kind).toBe("fail");
  });

  it.each([
    "http://jarvis_ci:jarvis_ci@127.0.0.1:5436/jarvis_ci",
    "mysql://jarvis_ci:jarvis_ci@127.0.0.1:5436/jarvis_ci",
    "file:///tmp/jarvis_ci",
  ])("rejects non-PostgreSQL scheme %s", (databaseUrl) => {
    const decision = evaluatePgTestTarget({
      env: { [PG_TEST_REQUIRED_ENV]: "1", [PG_TEST_DATABASE_URL_ENV]: databaseUrl },
    });
    expect(decision.kind).toBe("fail");
  });

  it.each([
    "postgresql://jarvis_ci:jarvis_ci@example.com:5436/jarvis_ci?schema=public",
    "postgresql://jarvis_ci:jarvis_ci@db.internal:5436/jarvis_ci?schema=public",
    "postgresql://jarvis_ci:jarvis_ci@localhost.localdomain:5436/jarvis_ci?schema=public",
  ])("rejects public/remote hostname %s", (databaseUrl) => {
    const decision = evaluatePgTestTarget({
      env: { [PG_TEST_REQUIRED_ENV]: "1", [PG_TEST_DATABASE_URL_ENV]: databaseUrl },
    });
    expect(decision.kind).toBe("fail");
    if (decision.kind === "fail") expect(decision.reason).toContain("loopback");
  });

  it.each([
    "postgresql://jarvis_ci:jarvis_ci@10.0.0.5:5436/jarvis_ci?schema=public",
    "postgresql://jarvis_ci:jarvis_ci@192.168.1.10:5436/jarvis_ci?schema=public",
    "postgresql://jarvis_ci:jarvis_ci@172.16.0.1:5436/jarvis_ci?schema=public",
  ])("rejects private LAN IP %s", (databaseUrl) => {
    expect(
      evaluatePgTestTarget({
        env: { [PG_TEST_REQUIRED_ENV]: "1", [PG_TEST_DATABASE_URL_ENV]: databaseUrl },
      }).kind,
    ).toBe("fail");
  });

  it.each([
    "postgresql://jarvis_ci:jarvis_ci@8.8.8.8:5436/jarvis_ci?schema=public",
    "postgresql://jarvis_ci:jarvis_ci@1.1.1.1:5436/jarvis_ci?schema=public",
  ])("rejects public IP %s", (databaseUrl) => {
    expect(
      evaluatePgTestTarget({
        env: { [PG_TEST_REQUIRED_ENV]: "1", [PG_TEST_DATABASE_URL_ENV]: databaseUrl },
      }).kind,
    ).toBe("fail");
  });

  it("rejects port 5432", () => {
    const decision = evaluatePgTestTarget({
      env: {
        [PG_TEST_REQUIRED_ENV]: "1",
        [PG_TEST_DATABASE_URL_ENV]:
          "postgresql://jarvis_ci:jarvis_ci@127.0.0.1:5432/jarvis_ci?schema=public",
      },
    });
    expect(decision.kind).toBe("fail");
  });

  it("rejects port 5433", () => {
    const decision = evaluatePgTestTarget({
      env: {
        [PG_TEST_REQUIRED_ENV]: "1",
        [PG_TEST_DATABASE_URL_ENV]:
          "postgresql://jarvis_ci:jarvis_ci@127.0.0.1:5433/jarvis_ci?schema=public",
      },
    });
    expect(decision.kind).toBe("fail");
  });

  it.each(["5434", "5435", "5437", "6543", "1111"])("rejects port %s", (port) => {
    const decision = evaluatePgTestTarget({
      env: {
        [PG_TEST_REQUIRED_ENV]: "1",
        [PG_TEST_DATABASE_URL_ENV]: `postgresql://jarvis_ci:jarvis_ci@127.0.0.1:${port}/jarvis_ci?schema=public`,
      },
    });
    expect(decision.kind).toBe("fail");
    if (decision.kind === "fail") expect(decision.reason).toContain(String(PG_TEST_ALLOWED_PORT));
  });

  it("rejects missing database name", () => {
    const decision = evaluatePgTestTarget({
      env: {
        [PG_TEST_REQUIRED_ENV]: "1",
        [PG_TEST_DATABASE_URL_ENV]: "postgresql://jarvis_ci:jarvis_ci@127.0.0.1:5436/?schema=public",
      },
    });
    expect(decision.kind).toBe("fail");
  });

  it.each([
    "postgres",
    "jarvis",
    "production",
    "jarvis_prod",
    "jarvis_ci_prod",
    "jarvis_test",
    "jarvis_test-foo",
    "jarvis_test_foo/bar",
  ])("rejects production-like or unsafe database name %s", (dbName) => {
    const url = `postgresql://jarvis_ci:jarvis_ci@127.0.0.1:5436/${encodeURIComponent(dbName)}?schema=public`;
    const decision = evaluatePgTestTarget({
      env: { [PG_TEST_REQUIRED_ENV]: "1", [PG_TEST_DATABASE_URL_ENV]: url },
    });
    expect(decision.kind).toBe("fail");
  });

  it("never includes credentials or full URL in error messages", () => {
    const password = "super-secret-password";
    const user = "admin-user";
    const databaseUrl =
      "postgresql://admin-user:super-secret-password@example.com:5432/production?password=super-secret-password";
    const decision = evaluatePgTestTarget({
      env: { [PG_TEST_REQUIRED_ENV]: "1", [PG_TEST_DATABASE_URL_ENV]: databaseUrl },
    });
    expect(decision.kind).toBe("fail");
    if (decision.kind === "fail") {
      expect(decision.reason).not.toContain(password);
      expect(decision.reason).not.toContain(user);
      expect(decision.reason).not.toContain(databaseUrl);
    }
    expect(() =>
      assertSafePgTestTarget({
        env: { [PG_TEST_REQUIRED_ENV]: "1", [PG_TEST_DATABASE_URL_ENV]: databaseUrl },
      }),
    ).toThrow(PgTestTargetError);
    try {
      assertSafePgTestTarget({
        env: { [PG_TEST_REQUIRED_ENV]: "1", [PG_TEST_DATABASE_URL_ENV]: databaseUrl },
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      expect(message).not.toContain(password);
      expect(message).not.toContain(user);
      expect(message).not.toContain(databaseUrl);
    }
  });

  it("rejects IPv4-mapped IPv6 addresses conservatively", () => {
    const decision = evaluatePgTestTarget({
      env: {
        [PG_TEST_REQUIRED_ENV]: "1",
        [PG_TEST_DATABASE_URL_ENV]:
          "postgresql://jarvis_ci:jarvis_ci@[::ffff:127.0.0.1]:5436/jarvis_ci?schema=public",
      },
    });
    expect(decision.kind).toBe("fail");
  });

  it("rejects IPv6 zone identifiers conservatively", () => {
    const decision = evaluatePgTestTarget({
      env: {
        [PG_TEST_REQUIRED_ENV]: "1",
        [PG_TEST_DATABASE_URL_ENV]:
          "postgresql://jarvis_ci:jarvis_ci@[::1%25lo0]:5436/jarvis_ci?schema=public",
      },
    });
    expect(decision.kind).toBe("fail");
  });

  it("rejects URL credential edge cases when missing", () => {
    const decision = evaluatePgTestTarget({
      env: {
        [PG_TEST_REQUIRED_ENV]: "1",
        [PG_TEST_DATABASE_URL_ENV]: "postgresql://127.0.0.1:5436/jarvis_ci?schema=public",
      },
    });
    expect(decision.kind).toBe("fail");
  });

  it("rejects encoded path tricks and extra path segments", () => {
    const cases = [
      "postgresql://jarvis_ci:jarvis_ci@127.0.0.1:5436/jarvis_ci%2Fextra?schema=public",
      "postgresql://jarvis_ci:jarvis_ci@127.0.0.1:5436/jarvis_ci/extra?schema=public",
      "postgresql://jarvis_ci:jarvis_ci@127.0.0.1:5436/%2e%2e/jarvis_ci?schema=public",
    ];
    for (const databaseUrl of cases) {
      expect(
        evaluatePgTestTarget({
          env: { [PG_TEST_REQUIRED_ENV]: "1", [PG_TEST_DATABASE_URL_ENV]: databaseUrl },
        }).kind,
      ).toBe("fail");
    }
  });

  it("rejects trailing-dot hostnames", () => {
    const decision = evaluatePgTestTarget({
      env: {
        [PG_TEST_REQUIRED_ENV]: "1",
        [PG_TEST_DATABASE_URL_ENV]:
          "postgresql://jarvis_ci:jarvis_ci@localhost.:5436/jarvis_ci?schema=public",
      },
    });
    expect(decision.kind).toBe("fail");
  });

  it("rejects query/fragment surprises", () => {
    const cases = [
      "postgresql://jarvis_ci:jarvis_ci@127.0.0.1:5436/jarvis_ci?schema=public&sslmode=require",
      "postgresql://jarvis_ci:jarvis_ci@127.0.0.1:5436/jarvis_ci?host=evil.example",
      "postgresql://jarvis_ci:jarvis_ci@127.0.0.1:5436/jarvis_ci?schema=public#fragment",
    ];
    for (const databaseUrl of cases) {
      expect(
        evaluatePgTestTarget({
          env: { [PG_TEST_REQUIRED_ENV]: "1", [PG_TEST_DATABASE_URL_ENV]: databaseUrl },
        }).kind,
      ).toBe("fail");
    }
  });

  it("treats missing opt-in as not required", () => {
    expect(isPgTestRequired({ env: {} })).toBe(false);
    expect(isPgTestRequired({ env: { [PG_TEST_REQUIRED_ENV]: "0" } })).toBe(false);
    expect(isPgTestRequired({ env: { [PG_TEST_REQUIRED_ENV]: "1" } })).toBe(true);
  });

  it("assertSafePgTestTarget throws typed error without credentials", () => {
    expect(() =>
      assertSafePgTestTarget({
        env: {
          [PG_TEST_REQUIRED_ENV]: "1",
          [PG_TEST_DATABASE_URL_ENV]: "postgresql://u:p@example.com:5436/jarvis_ci?schema=public",
        },
      }),
    ).toThrow(PgTestTargetError);
  });
});
