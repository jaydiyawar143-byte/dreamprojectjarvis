import { pathToFileURL } from "node:url";

/**
 * Fail-closed PostgreSQL integration-test target guard.
 *
 * Integration suites must only run against an explicitly supplied, separate,
 * local test database. This module validates the target before any PrismaClient
 * is constructed or any connection is attempted. It never resolves DNS, never
 * reads .env files, and never includes credentials or the full database URL in
 * errors.
 */

export const PG_TEST_REQUIRED_ENV = "JARVIS_REQUIRE_POSTGRES";
export const PG_TEST_DATABASE_URL_ENV = "DATABASE_URL";
export const PG_TEST_ALLOWED_PORT = 5436;
export const PG_TEST_ALLOWED_DB_NAMES = new Set(["jarvis_ci"]);
export const PG_TEST_DB_NAME_PATTERN = /^jarvis_test_[A-Za-z0-9_]+$/;
const PG_TEST_ALLOWED_HOSTS = new Set(["localhost", "127.0.0.1", "::1"]);

export type PgTestTargetDecision =
  | { kind: "skip"; reason: string }
  | { kind: "fail"; reason: string }
  | { kind: "run"; databaseUrl: string; databaseName: string; host: string };

export interface PgTestTargetOptions {
  /** Process env snapshot. Defaults to process.env. */
  env?: NodeJS.ProcessEnv;
  /** Explicit opt-in value. Defaults to env[PG_TEST_REQUIRED_ENV]. */
  requirePostgres?: string | undefined;
  /** Explicit database URL. Defaults to env[PG_TEST_DATABASE_URL_ENV]. */
  databaseUrl?: string | undefined;
}

export class PgTestTargetError extends Error {
  readonly reason: string;

  constructor(reason: string) {
    super(`Unsafe PostgreSQL integration-test target: ${reason}`);
    this.name = "PgTestTargetError";
    this.reason = reason;
  }
}

function hasOwn(obj: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function readEnvValue(env: NodeJS.ProcessEnv, key: string): string | undefined {
  if (!hasOwn(env, key)) return undefined;
  const value = env[key];
  return typeof value === "string" ? value : undefined;
}

function normalizeHost(hostname: string): string {
  const lower = hostname.toLowerCase();
  if (lower.startsWith("[") && lower.endsWith("]")) {
    return lower.slice(1, -1);
  }
  return lower;
}

function hasControlOrWhitespace(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f || /\s/u.test(value[i] ?? "")) return true;
  }
  return false;
}

function isSafeDatabaseName(name: string): boolean {
  return PG_TEST_ALLOWED_DB_NAMES.has(name) || PG_TEST_DB_NAME_PATTERN.test(name);
}

function describeTarget(url: URL): string {
  const host = normalizeHost(url.hostname);
  const port = url.port === "" ? "<default>" : url.port;
  const dbName = decodeDatabaseName(url.pathname);
  const dbLabel = dbName === null ? "<invalid>" : dbName === "" ? "<missing>" : "<redacted>";
  return `host=${host || "<missing>"} port=${port} db=${dbLabel}`;
}

function decodeDatabaseName(pathname: string): string | null {
  const raw = pathname.startsWith("/") ? pathname.slice(1) : pathname;
  if (raw === "") return "";
  if (raw.includes("/")) return null;
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

function fail(reason: string): PgTestTargetDecision {
  return { kind: "fail", reason };
}

export function isPgTestRequired(options: PgTestTargetOptions = {}): boolean {
  const env = options.env ?? process.env;
  const raw = options.requirePostgres ?? readEnvValue(env, PG_TEST_REQUIRED_ENV);
  return raw === "1";
}

export function evaluatePgTestTarget(options: PgTestTargetOptions = {}): PgTestTargetDecision {
  const env = options.env ?? process.env;
  const required = isPgTestRequired({ env, requirePostgres: options.requirePostgres });
  const hasDatabaseUrlArg = hasOwn(options as object, "databaseUrl");
  const databaseUrl = hasDatabaseUrlArg
    ? options.databaseUrl
    : readEnvValue(env, PG_TEST_DATABASE_URL_ENV);

  // Opt-in is the authorization gate. A DATABASE_URL present in process.env
  // must not independently authorize execution.
  if (!required) {
    return {
      kind: "skip",
      reason: `${PG_TEST_REQUIRED_ENV}!=1; PostgreSQL integration tests are not explicitly opted in.`,
    };
  }

  if (databaseUrl === undefined) {
    return fail(`${PG_TEST_DATABASE_URL_ENV} is required when ${PG_TEST_REQUIRED_ENV}=1.`);
  }

  if (databaseUrl === "") {
    return fail(`${PG_TEST_DATABASE_URL_ENV} is empty.`);
  }

  if (hasControlOrWhitespace(databaseUrl)) {
    return fail(`${PG_TEST_DATABASE_URL_ENV} contains control characters or whitespace.`);
  }

  let url: URL;
  try {
    url = new URL(databaseUrl);
  } catch {
    return fail(`${PG_TEST_DATABASE_URL_ENV} is not a valid URL.`);
  }

  if (url.protocol !== "postgresql:" && url.protocol !== "postgres:") {
    return fail(`scheme must be postgresql/postgres (${describeTarget(url)}).`);
  }

  if (url.username === "" || url.password === "") {
    return fail("URL credentials are required (username and password).");
  }

  if (url.hostname === "") {
    return fail("database host is missing.");
  }

  const host = normalizeHost(url.hostname);
  if (host.includes(".") && host.endsWith(".")) {
    return fail("trailing-dot hostnames are not allowed.");
  }
  if (!PG_TEST_ALLOWED_HOSTS.has(host)) {
    return fail(`host must be an explicit loopback literal (${describeTarget(url)}).`);
  }

  if (url.port === "") {
    return fail(`port ${PG_TEST_ALLOWED_PORT} is required (${describeTarget(url)}).`);
  }
  if (!/^[0-9]+$/.test(url.port)) {
    return fail(`port must be numeric (${describeTarget(url)}).`);
  }
  const port = Number(url.port);
  if (port !== PG_TEST_ALLOWED_PORT) {
    return fail(`port ${PG_TEST_ALLOWED_PORT} is required (${describeTarget(url)}).`);
  }

  const dbName = decodeDatabaseName(url.pathname);
  if (dbName === null) {
    return fail("database name is malformed.");
  }
  if (dbName === "") {
    return fail("database name is required.");
  }
  if (hasControlOrWhitespace(dbName)) {
    return fail("database name contains control characters or whitespace.");
  }
  if (!isSafeDatabaseName(dbName)) {
    return fail("database name must be jarvis_ci or jarvis_test_<safe suffix>.");
  }

  if (url.search !== "" && url.search !== "?schema=public") {
    return fail("only ?schema=public is allowed as a query string.");
  }
  if (url.hash !== "") {
    return fail("URL fragments are not allowed.");
  }

  // The caller already supplied the URL explicitly; return it unchanged after validation.
  // Never log/throw this value.
  return { kind: "run", databaseUrl, databaseName: dbName, host };
}

export function assertSafePgTestTarget(options: PgTestTargetOptions = {}): PgTestTargetDecision {
  const decision = evaluatePgTestTarget(options);
  if (decision.kind === "fail") throw new PgTestTargetError(decision.reason);
  return decision;
}

export function isDirectPgGuardExecution(argv1 = process.argv[1], importMetaUrl = import.meta.url): boolean {
  if (typeof argv1 !== "string" || argv1.length === 0) return false;
  try {
    return importMetaUrl === pathToFileURL(argv1).href;
  } catch {
    return false;
  }
}

// A small CLI aid for local checks; it prints no URL/credentials.
if (isDirectPgGuardExecution()) {
  const decision = evaluatePgTestTarget();
  if (decision.kind === "run") {
    console.log(`PG test target OK: host=${decision.host} port=${PG_TEST_ALLOWED_PORT} db=${decision.databaseName}`);
    process.exit(0);
  }
  if (decision.kind === "skip") {
    console.log(`PG test target SKIP: ${decision.reason}`);
    process.exit(0);
  }
  console.error(decision.reason);
  process.exit(1);
}
