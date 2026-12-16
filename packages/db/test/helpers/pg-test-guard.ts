// ---------------------------------------------------------------------------
// The guard in front of every destructive PostgreSQL integration suite.
//
// WHAT IT DECIDES, BEFORE ANY CLIENT EXISTS: may this process write to the
// database named by its environment? It answers from the environment alone — it
// opens no connection, reads no file, loads no `.env`, and returns reasons that
// are FIXED WORDS: never the URL, the host, the database name or a credential.
//
// A suite runs only when ALL of these hold, and otherwise is skipped (the flag
// is absent) or fails loudly (the flag is present but the target is not safe):
//
//   1. JARVIS_REQUIRE_POSTGRES is exactly "1". Without it the suite is not
//      being asked for, and nothing is touched however DATABASE_URL looks.
//   2. DATABASE_URL is set, and is a single, well-formed postgres URL.
//   3. Its host is this machine (loopback). A remote database is never a
//      throwaway one.
//   4. Its port is explicit and exactly 5436.
//   5. Its database name is allowlisted: jarvis_ci or jarvis_test_<safe suffix>.
//   6. Nothing in the URL redirects the connection elsewhere (`host=`,
//      `hostaddr=`, a socket path, several hosts) and no unexpected query/fragment.
//
// There is no fallback: a missing or unsafe value never turns into another
// database. The caller passes the VALIDATED url to its client explicitly, so the
// client cannot read a different one from the environment.
// ---------------------------------------------------------------------------

export type PostgresGuardReason =
  | "NOT_REQUESTED"
  | "DATABASE_URL_MISSING"
  | "DATABASE_URL_MALFORMED"
  | "NOT_A_POSTGRES_URL"
  | "AMBIGUOUS_TARGET"
  | "HOST_NOT_LOOPBACK"
  | "PORT_NOT_EXPLICIT"
  | "PORT_NOT_ALLOWED"
  | "DATABASE_NAME_MISSING"
  | "DATABASE_NAME_NOT_FOR_TESTING"
  | "CREDENTIALS_REQUIRED";

export type PostgresGuardDecision =
  | { run: true; url: string }
  | { run: false; required: boolean; reason: PostgresGuardReason };

const ALLOWED_PORT = "5436";
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);
const ALLOWED_DB_NAMES = new Set(["jarvis_ci"]);
const TEST_DB_NAME_PATTERN = /^jarvis_test_[A-Za-z0-9_]+$/;

function hasControlOrWhitespace(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f || /\s/u.test(value[i] ?? "")) return true;
  }
  return false;
}

function decodeDatabaseName(pathname: string): string | null {
  const raw = pathname.startsWith("/") ? pathname.slice(1) : pathname;
  if (raw === "") return "";
  if (raw.includes("/")) return null;
  try {
    const decoded = decodeURIComponent(raw);
    if (decoded.includes("/") || decoded.includes("\\")) return null;
    if (hasControlOrWhitespace(decoded)) return null;
    return decoded;
  } catch {
    return null;
  }
}

function isAllowedDatabaseName(name: string): boolean {
  return ALLOWED_DB_NAMES.has(name) || TEST_DB_NAME_PATTERN.test(name);
}

export function evaluatePostgresTestTarget(env: Record<string, string | undefined>): PostgresGuardDecision {
  const required = env.JARVIS_REQUIRE_POSTGRES === "1";
  const refuse = (reason: PostgresGuardReason): PostgresGuardDecision => ({ run: false, required, reason });

  if (!required) return refuse("NOT_REQUESTED");

  const raw = env.DATABASE_URL;
  if (typeof raw !== "string" || raw.trim().length === 0) return refuse("DATABASE_URL_MISSING");
  const text = raw.trim();

  // A second URL, a comma-separated host list, or whitespace inside the value:
  // a client may read any of these as a different target than the one checked.
  if (/\s/.test(text) || text.includes(",")) return refuse("AMBIGUOUS_TARGET");
  if (hasControlOrWhitespace(text)) return refuse("DATABASE_URL_MALFORMED");

  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return refuse("DATABASE_URL_MALFORMED");
  }

  if (url.protocol !== "postgresql:" && url.protocol !== "postgres:") return refuse("NOT_A_POSTGRES_URL");

  if (url.username === "" || url.password === "") return refuse("CREDENTIALS_REQUIRED");

  // A parameter that moves the connection somewhere the authority part does not say.
  for (const name of ["host", "hostaddr", "port", "dbname", "service", "socket"]) {
    if (url.searchParams.has(name)) return refuse("AMBIGUOUS_TARGET");
  }

  if (url.hostname === "" || !LOOPBACK_HOSTS.has(url.hostname.toLowerCase())) return refuse("HOST_NOT_LOOPBACK");

  // An absent port means the default, 5432: the development database.
  if (url.port === "") return refuse("PORT_NOT_EXPLICIT");
  if (!/^[0-9]+$/.test(url.port) || url.port !== ALLOWED_PORT) return refuse("PORT_NOT_ALLOWED");

  const database = decodeDatabaseName(url.pathname);
  if (database === null) return refuse("DATABASE_NAME_MISSING");
  if (database.length === 0) return refuse("DATABASE_NAME_MISSING");
  if (!isAllowedDatabaseName(database)) return refuse("DATABASE_NAME_NOT_FOR_TESTING");

  if (url.search !== "" && url.search !== "?schema=public") return refuse("AMBIGUOUS_TARGET");
  if (url.hash !== "") return refuse("AMBIGUOUS_TARGET");

  return { run: true, url: text };
}

/**
 * The sentence a suite fails with when the flag is set and the target is not
 * safe. Fixed words only.
 */
export function postgresGuardFailure(reason: PostgresGuardReason): string {
  return `JARVIS_REQUIRE_POSTGRES=1 was set, but the PostgreSQL test target is not safe to use (${reason}). Nothing was connected to. Point DATABASE_URL at a dedicated, loopback test database on its own port.`;
}
