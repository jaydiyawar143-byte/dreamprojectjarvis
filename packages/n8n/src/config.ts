import { z } from "zod";
import { checkN8nUrl, createGuardedOutbound, type N8nOutbound, type N8nUrlRefusal } from "./outbound.js";

// ---------------------------------------------------------------------------
// n8n configuration (Sprint 5.4)
// ---------------------------------------------------------------------------
// Mirrors packages/whatsapp/src/config.ts and packages/google-ads/src/config.ts.
// Every value is server-side; nothing here is ever sent to a browser.
//
// TWO SECRETS, OPPOSITE DIRECTIONS — conflating them would let anyone who can
// read one direction forge the other:
//
//   apiKey         JARVIS -> n8n. Sent as X-N8N-API-KEY on Public REST API
//                  requests only — never to a webhook (n8n Phase B.4-1), where
//                  the workflow could read it.
//   callbackSecret n8n -> JARVIS. The HMAC key n8n uses to sign result
//                  callbacks, proving to us that the caller is n8n.
//
// The API key must NEVER be accepted as a callback credential: n8n workflows
// are frequently shared and their nodes can leak an outbound key.
//
// TWO WAYS TO BUILD IT, never mixed. `createN8nConfig` uses exactly what it is
// given. `createN8nConfigFromEnv` is the one path to the DEPLOYMENT's own
// connection, and a caller has to ask for it by name.
// ---------------------------------------------------------------------------

/** Truncation ceiling for anything n8n returns that we persist. */
export const N8N_MAX_SUMMARY_LENGTH = 2000;

/** Callbacks older than this are rejected even when correctly signed. */
export const N8N_DEFAULT_CALLBACK_MAX_AGE_MS = 5 * 60 * 1000;

const n8nConfigSchema = z.object({
  baseUrl: z.string().url("N8N_BASE_URL must be an absolute URL"),
  apiKey: z.string().min(1, "N8N_API_KEY is required"),
  callbackSecret: z.string().min(1, "N8N_CALLBACK_SECRET is required"),
  /**
   * A workflow can legitimately run for a while, but the TRIGGER request must
   * return quickly — results arrive via callback, not by holding the socket.
   */
  timeoutMs: z.coerce.number().positive().max(120000).default(15000),
  callbackMaxAgeMs: z.coerce.number().positive().default(N8N_DEFAULT_CALLBACK_MAX_AGE_MS),
});

export type N8nConfig = z.infer<typeof n8nConfigSchema> & {
  /** Set for a customer's connection: the only way its requests may leave. Absent: the operator's own. */
  outbound?: N8nOutbound;
};

export interface N8nConfigInput {
  baseUrl?: string;
  apiKey?: string;
  callbackSecret?: string;
  timeoutMs?: number;
  callbackMaxAgeMs?: number;
}

/**
 * The ONE validation of n8n configuration: the schema above, applied to whatever
 * it is given. Returns the config, or the NAMES of the fields that failed —
 * never a value, which for two of the three is a secret.
 *
 * `createN8nConfig` throws from this, and `inspectN8nConfig` describes it, so
 * there is no second parser that could disagree with the first.
 */
function parseN8nConfig(input: N8nConfigInput): { ok: true; config: N8nConfig } | { ok: false; fields: string[]; messages: string } {
  const raw = {
    baseUrl: input.baseUrl,
    apiKey: input.apiKey,
    callbackSecret: input.callbackSecret,
    timeoutMs: input.timeoutMs,
    callbackMaxAgeMs: input.callbackMaxAgeMs,
  };

  const result = n8nConfigSchema.safeParse(raw);
  if (result.success) return { ok: true, config: result.data };

  const errors = result.error.flatten().fieldErrors;
  return {
    ok: false,
    fields: Object.keys(errors),
    messages: Object.entries(errors)
      .map(([k, v]) => `${k}: ${v?.join(", ")}`)
      .join("; "),
  };
}

/** The deployment's settings as input. The schema coerces and validates them. */
function deploymentInput(env: NodeJS.ProcessEnv): N8nConfigInput {
  return {
    baseUrl: env.N8N_BASE_URL,
    apiKey: env.N8N_API_KEY,
    callbackSecret: env.N8N_CALLBACK_SECRET,
    timeoutMs: env.N8N_TIMEOUT_MS as unknown as number | undefined,
  };
}

/** From exactly what is given: nothing is inherited from the environment. */
export function createN8nConfig(input: N8nConfigInput): N8nConfig {
  const parsed = parseN8nConfig(input);
  if (!parsed.ok) {
    // Field NAMES only — the values are secrets.
    throw new Error(`n8n configuration error: ${parsed.messages}`);
  }
  return parsed.config;
}

const URL_REFUSALS: Readonly<Record<N8nUrlRefusal, string>> = {
  "invalid-url": "is not a usable web address",
  "not-https": "must use https",
  credentials: "must not contain a username or password",
  port: "must use port 443, 5678 or 8443",
  "ambiguous-address": "must spell its host in the ordinary way",
  address: "must not be a private, local or reserved address",
  "host-name": "must be a public host name",
};

/**
 * n8n Phase B.4-1.1 — a CUSTOMER's connection. Held to the outbound policy: the
 * address is judged here, and every request is resolved, judged and pinned by
 * the guarded transport. Nothing is taken from the environment.
 */
export function createCustomerN8nConfig(input: N8nConfigInput): N8nConfig {
  const config = createN8nConfig(input);
  const checked = checkN8nUrl(input.baseUrl);
  // The reason only — never the address.
  const refusal = !checked.ok
    ? URL_REFUSALS[checked.refusal]
    : /[?#]/.test(config.baseUrl)
      ? "must not contain a query or fragment"
      : null;
  if (refusal) throw new Error(`n8n configuration error: baseUrl ${refusal}`);
  return { ...config, outbound: createGuardedOutbound() };
}

/** The deployment's own connection, from its operator's N8N_* variables. */
export function createN8nConfigFromEnv(env: NodeJS.ProcessEnv = process.env): N8nConfig {
  return createN8nConfig(deploymentInput(env));
}

export function isN8nConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.N8N_BASE_URL && env.N8N_API_KEY && env.N8N_CALLBACK_SECRET);
}

/** What the server's n8n configuration amounts to. */
export type N8nConfigState =
  /** None of the three required values is set. */
  | "NOT_CONFIGURED"
  /** Some are set and some are missing. */
  | "PARTIAL"
  /** All three are set, but at least one does not validate (a base URL with no scheme, a bad timeout). */
  | "INVALID"
  /** All three are set and the schema accepts them. */
  | "VALID";

export type N8nConfigField = "baseUrl" | "apiKey" | "callbackSecret";

export interface N8nConfigInspection {
  state: N8nConfigState;
  /** Whether each required value is set at all. A fact about presence, never about validity. */
  present: Record<N8nConfigField, boolean>;
  /**
   * Whether each required value is set AND accepted. This — not `present` — is
   * what "configured" means, so a field that is present but invalid is not
   * counted as set up anywhere.
   */
  usable: Record<N8nConfigField, boolean>;
  /** Names of the fields the schema rejected. Names only. */
  invalid: string[];
}

/**
 * The single answer to "is n8n configured, and is it configured correctly?".
 *
 * Every surface that decides something from n8n's configuration — the health
 * check, the connection state, the permissions, the capability list — asks
 * this instead of reading the environment itself. Presence of a variable is not
 * proof that it can be used: `N8N_BASE_URL=n8n.local` is present and cannot be
 * called. Never throws, and carries no value of any variable.
 */
export function inspectN8nConfig(env: NodeJS.ProcessEnv = process.env): N8nConfigInspection {
  const present: Record<N8nConfigField, boolean> = {
    baseUrl: Boolean(env.N8N_BASE_URL),
    apiKey: Boolean(env.N8N_API_KEY),
    callbackSecret: Boolean(env.N8N_CALLBACK_SECRET),
  };
  const count = Object.values(present).filter(Boolean).length;

  if (count === 0) {
    return { state: "NOT_CONFIGURED", present, usable: { baseUrl: false, apiKey: false, callbackSecret: false }, invalid: [] };
  }

  // The SAME schema, over the environment it was given — not process.env.
  const parsed = parseN8nConfig(deploymentInput(env));
  const rejected = new Set(parsed.ok ? [] : parsed.fields);

  // A field is usable when it is set and the schema did not reject it. When a
  // field is missing the schema rejects it too, so `present` is checked as well.
  const usable: Record<N8nConfigField, boolean> = {
    baseUrl: present.baseUrl && !rejected.has("baseUrl"),
    apiKey: present.apiKey && !rejected.has("apiKey"),
    callbackSecret: present.callbackSecret && !rejected.has("callbackSecret"),
  };

  const invalid = (parsed.ok ? [] : parsed.fields).filter((field) => field !== "baseUrl" && field !== "apiKey" && field !== "callbackSecret" ? true : present[field as N8nConfigField]);

  if (count < 3) return { state: "PARTIAL", present, usable, invalid };
  return { state: parsed.ok ? "VALID" : "INVALID", present, usable, invalid };
}

/**
 * Validates an n8n webhook path segment.
 *
 * This is a security control, not tidiness. A self-hosted n8n usually sits
 * inside the same network as JARVIS, so a path that can escape the configured
 * base URL turns the trigger into an SSRF primitive. Only a conservative
 * character set is allowed, and traversal, schemes and authority markers are
 * rejected outright.
 */
export function validateWebhookPath(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > 200) return null;

  // These checks run on the RAW value, BEFORE any normalisation. Stripping
  // leading slashes first would turn "//evil.test/x" into "evil.test/x" and
  // let an authority marker through — the containment must not depend on the
  // order of two rewrites.
  if (trimmed.includes("..")) return null;
  if (trimmed.includes("//")) return null; // "//host" is a protocol-relative authority
  if (trimmed.includes(":")) return null; // "scheme:" would re-target the request

  const normalized = trimmed.replace(/^\/+/, "").replace(/\/+$/, "");
  if (normalized.length === 0) return null;
  if (!/^[A-Za-z0-9._~\-/]+$/.test(normalized)) return null;
  return normalized;
}

/**
 * Builds the trigger URL from server config plus a validated path.
 *
 * Constructed via the URL API and then re-checked against the base origin, so
 * even a path that slipped through validation cannot leave the configured host.
 */
export function buildWebhookUrl(config: N8nConfig, webhookPath: string): string {
  const path = validateWebhookPath(webhookPath);
  if (!path) throw new Error("Invalid n8n webhook path");

  const base = config.baseUrl.replace(/\/+$/, "");
  const url = new URL(`${base}/webhook/${path}`);
  const baseOrigin = new URL(base).origin;
  if (url.origin !== baseOrigin) {
    throw new Error("Resolved n8n URL escaped the configured base URL");
  }
  return url.toString();
}

/** Bounds anything n8n returns before it reaches the database or a log. */
export function truncateSummary(
  value: unknown,
  max = N8N_MAX_SUMMARY_LENGTH
): string | null {
  if (value === undefined || value === null) return null;
  const text = typeof value === "string" ? value : JSON.stringify(value);
  if (typeof text !== "string" || text.length === 0) return null;
  return text.length <= max ? text : `${text.slice(0, max)}…[truncated]`;
}
