import type { CircuitBreakerOptions, RetryPolicy } from "@jarvis/core";

export interface OpenAIAdapterConfig {
  apiKey?: string;
  defaultModel?: string;
  timeoutMs?: number;
  maxRetries?: number;
  /**
   * Free-brain fallback — point the same adapter at an OpenAI-compatible
   * endpoint (NVIDIA, OpenRouter, a local Ollama). Absent means OpenAI
   * itself, and only then do the `OPENAI_*` environment defaults apply: a
   * fallback instance must never silently inherit the primary's key or
   * model name.
   */
  baseURL?: string;
  /** Provider identity for the chain, logs and error messages. */
  id?: string;
  name?: string;
  /** Extra headers the endpoint wants (OpenRouter attribution, say). */
  defaultHeaders?: Record<string, string>;
  /**
   * Whether the model accepts tool definitions. `false` strips tools (and
   * rewrites tool history as plain text) instead of failing every turn.
   * Default true, matching OpenAI.
   */
  supportsTools?: boolean;
  /**
   * Free-tier models vary: some accept tools, some reject the parameter.
   * When true, a 400 that names tools/functions is retried once without
   * them, so the turn still answers as plain chat. Default false.
   */
  retryWithoutToolsOnToolError?: boolean;
  /** R-26 — backoff bounds. `maxRetries` above still sets the retry count. */
  retryPolicy?: Partial<Omit<RetryPolicy, "maxRetries">>;
  /** R-27 — the circuit breaker this adapter instance owns. */
  circuitBreaker?: Partial<CircuitBreakerOptions>;
}

export interface OpenAIMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  name?: string;
  tool_call_id?: string;
  tool_calls?: Array<{
    id: string;
    type: "function";
    function: { name: string; arguments: string };
  }>;
}

export interface OpenAITool {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export interface OpenAICompletionParams {
  model: string;
  messages: OpenAIMessage[];
  temperature?: number;
  max_tokens?: number;
  tools?: OpenAITool[];
  tool_choice?: "auto" | "none" | { type: "function"; function: { name: string } };
  signal?: AbortSignal | null;
}

export interface OpenAICompletionResponse {
  id: string;
  object: string;
  created: number;
  model: string;
  choices: Array<{
    index: number;
    message: {
      role: "assistant";
      content: string | null;
      tool_calls?: Array<{
        id: string;
        type: "function";
        function: { name: string; arguments: string };
      }>;
    };
    finish_reason: string | null;
  }>;
  usage?: {
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
  };
}
