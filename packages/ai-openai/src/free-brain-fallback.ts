import type { IAIProvider } from "@jarvis/core";
import { OpenAIAdapter } from "./openai-adapter.js";

// ---------------------------------------------------------------------------
// Free/local brain fallback — opt-in providers behind the primary.
//
// The OpenUltron audit's first roadmap item, done with this repo's own
// parts: NVIDIA's free hosted models, OpenRouter's `:free` models and a
// local Ollama all speak the OpenAI chat-completions shape, so each is the
// same adapter pointed at another base URL. No gateway process holds the
// keys (the audit's warning about OmniRoute), and no third-party code is
// copied — the endpoints are configuration, not an integration.
//
// Rules, mirroring the voice/ElevenLabs config split:
//   - A provider exists only when its variable is set. Nothing set, no
//     provider, and the chain is exactly what it was before.
//   - A malformed optional value (bad URL, non-numeric timeout) must not
//     stop the API booting over a fallback. It skips that provider and
//     reports the FIELD name as a warning — never the value, which may be
//     a key.
//   - Keys are read here and kept on the adapter instance. They are never
//     returned, logged or placed in a config object a route could
//     serialise.
// ---------------------------------------------------------------------------

export interface FreeBrainFallbackResult {
  /** In chain order: NVIDIA, then OpenRouter, then local Ollama. */
  providers: IAIProvider[];
  /** Field names whose values were unusable; the provider was skipped. */
  warnings: string[];
}

const NVIDIA_BASE_URL = "https://integrate.api.nvidia.com/v1";
const NVIDIA_DEFAULT_MODEL = "nvidia/llama-3.3-nemotron-super-49b-v1";
const OPENROUTER_BASE_URL = "https://openrouter.ai/api/v1";
const OPENROUTER_DEFAULT_MODEL = "meta-llama/llama-3.3-70b-instruct:free";
const OLLAMA_BASE_URL = "http://localhost:11434/v1";
const OLLAMA_DEFAULT_MODEL = "llama3.1:8b";

function trimmed(env: NodeJS.ProcessEnv, field: string): string | undefined {
  const value = env[field]?.trim();
  return value ? value : undefined;
}

/** A positive integer, or undefined when absent/malformed (never throws). */
function positiveInt(env: NodeJS.ProcessEnv, field: string): number | undefined {
  const raw = trimmed(env, field);
  if (raw === undefined) return undefined;
  const value = Number(raw);
  return Number.isInteger(value) && value > 0 ? value : undefined;
}

function nonNegativeInt(env: NodeJS.ProcessEnv, field: string): number | undefined {
  const raw = trimmed(env, field);
  if (raw === undefined) return undefined;
  const value = Number(raw);
  return Number.isInteger(value) && value >= 0 ? value : undefined;
}

/** `false`/`0`/`no` switch tools off; anything else (incl. absent) leaves them on. */
function toolsEnabled(env: NodeJS.ProcessEnv, field: string): boolean {
  const raw = trimmed(env, field)?.toLowerCase();
  return raw !== "false" && raw !== "0" && raw !== "no";
}

/** An http(s) URL, or undefined when the value cannot be one. */
function httpUrl(raw: string): string | undefined {
  try {
    const url = new URL(raw);
    return url.protocol === "http:" || url.protocol === "https:" ? raw : undefined;
  } catch {
    return undefined;
  }
}

interface ProviderSpec {
  id: string;
  name: string;
  prefix: string;
  defaultBaseURL: string;
  defaultModel: string;
  apiKey: string;
  defaultTimeoutMs: number;
  defaultMaxRetries: number;
  defaultHeaders?: Record<string, string>;
}

function buildProvider(
  env: NodeJS.ProcessEnv,
  spec: ProviderSpec,
  warnings: string[]
): IAIProvider | undefined {
  const baseURLField = `${spec.prefix}_BASE_URL`;
  const rawBaseURL = trimmed(env, baseURLField);
  const baseURL = rawBaseURL === undefined ? spec.defaultBaseURL : httpUrl(rawBaseURL);
  if (baseURL === undefined) {
    warnings.push(baseURLField);
    return undefined;
  }

  return new OpenAIAdapter({
    id: spec.id,
    name: spec.name,
    apiKey: spec.apiKey,
    baseURL,
    defaultModel: trimmed(env, `${spec.prefix}_MODEL`) ?? spec.defaultModel,
    // A fallback that hangs is worse than no fallback: the primary has
    // already failed by the time this runs. Free tiers are slow, so the
    // hosted defaults are generous; a dead local Ollama refuses the
    // connection at once, and its timeout only bounds a hung one.
    timeoutMs: positiveInt(env, `${spec.prefix}_TIMEOUT_MS`) ?? spec.defaultTimeoutMs,
    maxRetries: nonNegativeInt(env, `${spec.prefix}_MAX_RETRIES`) ?? spec.defaultMaxRetries,
    supportsTools: toolsEnabled(env, `${spec.prefix}_TOOLS`),
    // Free models differ on tool support; a rejection retries as plain
    // chat instead of failing the turn (see the adapter).
    retryWithoutToolsOnToolError: true,
    defaultHeaders: spec.defaultHeaders,
  });
}

/**
 * The configured free/local fallback providers, in chain order.
 *
 *   NVIDIA_API_KEY      enables NVIDIA (free key from build.nvidia.com)
 *   OPENROUTER_API_KEY  enables OpenRouter (`:free` models)
 *   OLLAMA_MODEL or OLLAMA_BASE_URL
 *                       enables a local Ollama (no key needed)
 *
 * Each takes optional `<PREFIX>_MODEL`, `<PREFIX>_BASE_URL`,
 * `<PREFIX>_TIMEOUT_MS`, `<PREFIX>_MAX_RETRIES` and `<PREFIX>_TOOLS`
 * (`false` for a model without tool calling).
 */
export function createFreeBrainFallbackProviders(
  env: NodeJS.ProcessEnv = process.env
): FreeBrainFallbackResult {
  const providers: IAIProvider[] = [];
  const warnings: string[] = [];

  const nvidiaKey = trimmed(env, "NVIDIA_API_KEY");
  if (nvidiaKey) {
    const provider = buildProvider(
      env,
      {
        id: "nvidia",
        name: "NVIDIA",
        prefix: "NVIDIA",
        defaultBaseURL: NVIDIA_BASE_URL,
        defaultModel: NVIDIA_DEFAULT_MODEL,
        apiKey: nvidiaKey,
        defaultTimeoutMs: 45_000,
        defaultMaxRetries: 1,
      },
      warnings
    );
    if (provider) providers.push(provider);
  }

  const openRouterKey = trimmed(env, "OPENROUTER_API_KEY");
  if (openRouterKey) {
    const provider = buildProvider(
      env,
      {
        id: "openrouter",
        name: "OpenRouter",
        prefix: "OPENROUTER",
        defaultBaseURL: OPENROUTER_BASE_URL,
        defaultModel: OPENROUTER_DEFAULT_MODEL,
        apiKey: openRouterKey,
        defaultTimeoutMs: 45_000,
        defaultMaxRetries: 1,
        defaultHeaders: { "X-Title": "JARVIS" },
      },
      warnings
    );
    if (provider) providers.push(provider);
  }

  // Ollama needs no key; setting a model or a URL is the opt-in. The SDK
  // still requires a non-empty key string, so a placeholder goes in —
  // Ollama ignores it, and OLLAMA_API_KEY covers an authenticated proxy.
  if (trimmed(env, "OLLAMA_MODEL") || trimmed(env, "OLLAMA_BASE_URL")) {
    const provider = buildProvider(
      env,
      {
        id: "ollama",
        name: "Ollama",
        prefix: "OLLAMA",
        defaultBaseURL: OLLAMA_BASE_URL,
        defaultModel: OLLAMA_DEFAULT_MODEL,
        apiKey: trimmed(env, "OLLAMA_API_KEY") ?? "ollama",
        defaultTimeoutMs: 20_000,
        defaultMaxRetries: 0,
      },
      warnings
    );
    if (provider) providers.push(provider);
  }

  return { providers, warnings };
}
