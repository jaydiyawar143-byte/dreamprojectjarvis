// ---------------------------------------------------------------------------
// The PostgreSQL test guard — a pure decision, tested without a database.
//
// These tests build environments as plain objects. They connect to nothing,
// read no .env file and need no database, so they run in every normal pass.
// ---------------------------------------------------------------------------

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { evaluatePostgresTestTarget, postgresGuardFailure } from "./helpers/pg-test-guard.js";

const SAFE = "postgresql://jarvis_ci:jarvis_ci@127.0.0.1:5436/jarvis_ci?schema=public";
const env = (over: Record<string, string | undefined> = {}) => ({ JARVIS_REQUIRE_POSTGRES: "1", DATABASE_URL: SAFE, ...over });

describe("the guard runs a suite only for an explicit, dedicated test database", () => {
  it("accepts the dedicated CI database", () => {
    expect(evaluatePostgresTestTarget(env())).toEqual({ run: true, url: SAFE });
  });

  it.each([
    ["localhost", "postgresql://jarvis_ci:jarvis_ci@localhost:5436/jarvis_ci?schema=public"],
    ["127.0.0.1", "postgresql://jarvis_ci:jarvis_ci@127.0.0.1:5436/jarvis_ci?schema=public"],
    ["::1", "postgresql://jarvis_ci:jarvis_ci@[::1]:5436/jarvis_ci?schema=public"],
  ])("accepts explicit loopback host %s on 5436", (_label, url) => {
    expect(evaluatePostgresTestTarget(env({ DATABASE_URL: url }))).toEqual({ run: true, url });
  });

  it("accepts jarvis_test_* database names with safe characters", () => {
    const url = "postgresql://jarvis_ci:jarvis_ci@127.0.0.1:5436/jarvis_test_uee42b_01?schema=public";
    expect(evaluatePostgresTestTarget(env({ DATABASE_URL: url }))).toEqual({ run: true, url });
  });
});

describe("a missing guard flag runs nothing", () => {
  it.each([undefined, "", "0", "true", "yes", " 1", "1 "])("JARVIS_REQUIRE_POSTGRES=%j is not asking for it", (flag) => {
    const decision = evaluatePostgresTestTarget(env({ JARVIS_REQUIRE_POSTGRES: flag }));
    expect(decision).toEqual({ run: false, required: false, reason: "NOT_REQUESTED" });
  });

  it("does not run even when DATABASE_URL is perfectly safe", () => {
    expect(evaluatePostgresTestTarget({ DATABASE_URL: SAFE }).run).toBe(false);
  });

  it("a missing flag does not look at the URL at all — a development URL is not even refused, just not used", () => {
    const decision = evaluatePostgresTestTarget({ DATABASE_URL: "postgresql://u:p@db.prod.example:5432/jarvis" });
    expect(decision).toMatchObject({ run: false, required: false, reason: "NOT_REQUESTED" });
  });
});

describe("a missing database URL is refused, never replaced", () => {
  it.each([undefined, "", "   "])("DATABASE_URL=%j", (value) => {
    expect(evaluatePostgresTestTarget(env({ DATABASE_URL: value }))).toEqual({ run: false, required: true, reason: "DATABASE_URL_MISSING" });
  });
});

describe("an unsafe or ambiguous target is refused", () => {
  const refused = (url: string) => evaluatePostgresTestTarget(env({ DATABASE_URL: url }));

  it("refuses the development and deployment ports and every non-5436 port", () => {
    for (const port of ["5432", "5433", "5434", "55433", "5435", "5437", "6543", "1111"]) {
      expect(refused(`postgresql://u:p@127.0.0.1:${port}/jarvis_test`).reason).toBe("PORT_NOT_ALLOWED");
    }
  });

  it("refuses an absent port, which means the development default", () => {
    expect(refused("postgresql://u:p@127.0.0.1/jarvis_test").reason).toBe("PORT_NOT_EXPLICIT");
  });

  it("refuses a remote host, however test-like its name", () => {
    expect(refused("postgresql://u:p@db.example.com:5436/jarvis_test").reason).toBe("HOST_NOT_LOOPBACK");
    expect(refused("postgresql://u:p@10.0.0.5:5436/jarvis_test").reason).toBe("HOST_NOT_LOOPBACK");
  });

  it("refuses database names outside the approved allowlist/pattern", () => {
    for (const name of [
      "jarvis",
      "production",
      "latest",
      "test",
      "tests",
      "uee-ci-tmp",
      "jarvis_throwaway",
      "jarvis_prod",
      "jarvis_ci_prod",
      "jarvis_test",
      "jarvis_test-foo",
    ]) {
      expect(refused(`postgresql://u:p@127.0.0.1:5436/${name}`).reason).toBe("DATABASE_NAME_NOT_FOR_TESTING");
    }
    expect(refused("postgresql://u:p@127.0.0.1:5436/").reason).toBe("DATABASE_NAME_MISSING");
    expect(refused("postgresql://u:p@127.0.0.1:5436").reason).toBe("DATABASE_NAME_MISSING");
  });

  it("rejects encoded path separators, extra path segments, and malformed encoding", () => {
    for (const url of [
      "postgresql://u:p@127.0.0.1:5436/jarvis_ci%2Fextra?schema=public",
      "postgresql://u:p@127.0.0.1:5436/jarvis_ci%2F..%2Fpostgres?schema=public",
      "postgresql://u:p@127.0.0.1:5436/jarvis_ci/extra?schema=public",
      "postgresql://u:p@127.0.0.1:5436/jarvis_test_%2Fbad?schema=public",
      "postgresql://u:p@127.0.0.1:5436/jarvis_test_%5Cbad?schema=public",
      "postgresql://u:p@127.0.0.1:5436/%E0%A4%A?schema=public",
    ]) {
      expect(refused(url).reason).toBe("DATABASE_NAME_MISSING");
    }
  });

  it("refuses a URL that is not a single, well-formed postgres URL", () => {
    expect(refused("not a url").reason).toBe("AMBIGUOUS_TARGET");
    expect(refused("notaurl").reason).toBe("DATABASE_URL_MALFORMED");
    expect(refused("mysql://u:p@127.0.0.1:5436/jarvis_ci").reason).toBe("NOT_A_POSTGRES_URL");
    expect(refused("http://127.0.0.1:5436/jarvis_ci").reason).toBe("NOT_A_POSTGRES_URL");
    expect(refused(`${SAFE} postgresql://u:p@db.example.com:5432/x`).reason).toBe("AMBIGUOUS_TARGET");
    expect(refused("postgresql://u:p@127.0.0.1:5436,db.example.com:5432/jarvis_ci").reason).toBe("AMBIGUOUS_TARGET");
  });

  it("refuses a URL that redirects the connection elsewhere or has unexpected query/fragment", () => {
    expect(refused(`${SAFE}&host=db.example.com`).reason).toBe("AMBIGUOUS_TARGET");
    expect(refused(`${SAFE}&hostaddr=10.0.0.5`).reason).toBe("AMBIGUOUS_TARGET");
    expect(refused("postgresql://u:p@127.0.0.1:5436/jarvis_ci?host=/var/run/postgresql").reason).toBe("AMBIGUOUS_TARGET");
    expect(refused(`${SAFE}&port=5432`).reason).toBe("AMBIGUOUS_TARGET");
    expect(refused("postgresql://u:p@127.0.0.1:5436/jarvis_ci?schema=public&sslmode=disable").reason).toBe("AMBIGUOUS_TARGET");
    expect(refused("postgresql://u:p@127.0.0.1:5436/jarvis_ci?schema=private").reason).toBe("AMBIGUOUS_TARGET");
    expect(refused("postgresql://u:p@127.0.0.1:5436/jarvis_ci#frag").reason).toBe("AMBIGUOUS_TARGET");
  });

  it("refuses missing URL credentials", () => {
    expect(refused("postgresql://127.0.0.1:5436/jarvis_ci?schema=public").reason).toBe("CREDENTIALS_REQUIRED");
    expect(refused("postgresql://user@127.0.0.1:5436/jarvis_ci?schema=public").reason).toBe("CREDENTIALS_REQUIRED");
  });

  it("does not fall back: every refusal is `run: false` and carries no url", () => {
    for (const url of ["postgresql://u:p@127.0.0.1:5432/jarvis_ci", "garbage", "postgresql://u:p@db.example.com:5436/jarvis_ci", ""]) {
      const decision = evaluatePostgresTestTarget(env({ DATABASE_URL: url }));
      expect(decision.run).toBe(false);
      expect("url" in decision).toBe(false);
    }
  });
});

describe("what the guard says never contains the target", () => {
  const SECRET = "hunter2-very-secret";
  const urls = [
    `postgresql://admin:${SECRET}@db.internal.example:5432/prod_db`,
    `postgresql://admin:${SECRET}@127.0.0.1:5432/prod_db`,
    `postgresql://admin:${SECRET}@127.0.0.1:5436/prod_db`,
    `postgresql://admin:${SECRET}@127.0.0.1:5436/jarvis_test?host=elsewhere`,
  ];

  it("the decision and the failure sentence carry a fixed reason only", () => {
    for (const url of urls) {
      const decision = evaluatePostgresTestTarget(env({ DATABASE_URL: url }));
      expect(decision.run).toBe(false);
      if (decision.run) continue;
      const shown = JSON.stringify(decision) + postgresGuardFailure(decision.reason);
      for (const fragment of [SECRET, "admin", "db.internal.example", "prod_db", "127.0.0.1", "postgresql://"]) {
        expect(shown, `${decision.reason} leaked ${fragment}`).not.toContain(fragment);
      }
    }
  });

  it("the failure sentence says what was NOT done", () => {
    expect(postgresGuardFailure("PORT_RESERVED")).toMatch(/Nothing was connected to/);
  });
});


// Both destructive n8n suites choose their database through the guard and nothing else.
// These read the suites' SOURCE as text: they connect to nothing and run no suite.
const GUARDED_SUITES = ["n8n-lifecycle-uee42b-pg.integration.test.ts", "n8n-lifecycle-version-uee42c-pg.integration.test.ts"] as const;

describe.each(GUARDED_SUITES)("%s uses the guard and nothing else to choose its database", (file) => {
  const source = readFileSync(new URL(`./${file}`, import.meta.url), "utf8");

  it("loads no dotenv and reads no .env path", () => {
    expect(source).not.toMatch(/dotenv/i);
    // A path to a dotenv file as a string literal. `process.env` is the process
    // environment, not a file, and is how the guard is handed its input.
    expect(source).not.toMatch(/["'`/\\]\.env(\.[\w-]+)?["'`]/);
  });

  it("imports the shared guard, and has no weaker one of its own", () => {
    expect(source).toContain('from "./helpers/pg-test-guard.js"');
    expect(source).not.toMatch(/isSeparateDatabase|SAFE_TARGET/);
  });

  it("asks the guard, and builds the client only from the validated url", () => {
    expect(source).toContain("evaluatePostgresTestTarget(process.env)");
    expect(source).toMatch(/guard\.run\s*\n?\s*\? new PrismaClient\(\{ datasources: \{ db: \{ url: guard\.url \} \} \}\)/);
    expect(source).not.toMatch(/=\s*new PrismaClient\(\)/); // no environment-chosen client
  });

  it("constructs exactly one client, and only after the guard has been asked", () => {
    expect(source.match(/new PrismaClient\(/g)).toHaveLength(1);
    const asked = source.indexOf("evaluatePostgresTestTarget(process.env)");
    expect(asked).toBeGreaterThan(-1);
    expect(asked).toBeLessThan(source.indexOf("new PrismaClient("));
  });

  it("reads no environment variable except through the guard", () => {
    expect(source.match(/process\.env/g)).toHaveLength(1);
  });

  it("issues no query at import unless the guard approved the target", () => {
    // The connectivity probe sits inside `if (guard.run)`.
    expect(source).toMatch(/if \(guard\.run\) \{\s*try \{\s*await prisma\.\$queryRaw/);
    // And the client is released only if one was made.
    expect(source).toMatch(/if \(guard\.run\) await prisma\.\$disconnect\(\);|await prisma\.\$disconnect\(\);/);
  });

  it("fails, rather than skips, when the flag is set and the target is unsafe", () => {
    expect(source).toContain("if (!guard.run && guard.required) throw new Error(postgresGuardFailure(guard.reason))");
    // The throw must be reachable outside a skipped describe block.
    expect(source.indexOf("if (!guard.run && guard.required) throw new Error(postgresGuardFailure(guard.reason))")).toBeLessThan(source.indexOf("describe.skipIf("));
  });

  it("fails, rather than skips, when required and the safe target is unreachable", () => {
    expect(source).toContain("JARVIS_REQUIRE_POSTGRES=1 but the dedicated test database is not reachable");
    expect(source.indexOf("JARVIS_REQUIRE_POSTGRES=1 but the dedicated test database is not reachable")).toBeLessThan(source.indexOf("describe.skipIf("));
  });

  it("never prints the url, the host or the database name", () => {
    expect(source).not.toMatch(/console\.\w+\(/);
    expect(source).not.toMatch(/guard\.url[^;\n]*(Error|log|message)/);
  });
});

describe("the UEE-4.2C suite keeps every lifecycle, version-0 rollback and recovery assertion", () => {
  const source = readFileSync(new URL("./n8n-lifecycle-version-uee42c-pg.integration.test.ts", import.meta.url), "utf8");

  it.each([
    "a run created by the new code is version 1, explicitly",
    "a run an OLDER release inserts (the column is never named) takes the database default, 0",
    "version 0 + transmitted_at NULL + FAILED is NEVER retried",
    "a stale version-0 run that never recorded a send is NOT marked NOT_SENT",
    "a legacy run that DID record a send (backfilled) still times out",
    "a signed callback still settles an older-release run",
    "finds a run by the owner and the executor's id, and never another account's",
  ])("still contains the case %j", (title) => {
    expect(source).toContain(title);
  });

  it("is still skipped as a whole unless the guard approved AND the database answered", () => {
    expect(source).toContain("const run = guard.run && dbUp;");
    expect(source).toContain('describe.skipIf(!run)("UEE-4.2C — lifecycle_version"');
  });
});
