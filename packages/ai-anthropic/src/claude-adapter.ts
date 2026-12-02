import Anthropic from "@anthropic-ai/sdk";
import type {
  IAIProvider,
  AICompletionRequest,
  AICompletionResponse,
} from "@jarvis/core";
import { JarvisError, providerFailureLogRecord } from "@jarvis/core";
import type { ClaudeAdapterConfig } from "./types.js";
import {
  convertMessages,
  convertTools,
  convertToolChoice,
  convertResponse,
  forcedToolName,
} from "./message-converter.js";
import { executeWithRetry } from "./error-handler.js";

/** The default model. `CLAUDE_DEFAULT_MODEL` or the config can name another. */
export const DEFAULT_CLAUDE_MODEL = "claude-opus-5-5";

/** The models this adapter is written for. */
export const CLAUDE_MODELS = ["claude-opus-5-5", "claude-sonnet-5-5"] as const;

/**
 * Server-side refusal fallback: when a safety classifier declines a request,
 * the API re-runs it on a fallback model it picks by refusal category, in the
 * same call. A refusal that survives every fallback still comes back as
 * `stop_reason: "refusal"` (finishReason `content_filter`).
 */
const FALLBACK_BETA = "server-side-fallback-2026-07-01";

export class ClaudeAdapter implements IAIProvider {
  readonly id = "claude";
  readonly name = "Claude (Anthropic)";
  readonly defaultModel: string;

  private client: Anthropic;
  private timeoutMs: number;
  private maxRetries: number;

  constructor(config: ClaudeAdapterConfig = {}) {
    const apiKey = config.apiKey ?? process.env.ANTHROPIC_API_KEY;
    if (!apiKey) {
      throw new JarvisError(
        "INVALID_REQUEST",
        "Anthropic API key is required. Set ANTHROPIC_API_KEY environment variable."
      );
    }

    this.defaultModel = config.defaultModel ?? (process.env.CLAUDE_DEFAULT_MODEL || DEFAULT_CLAUDE_MODEL);
    // Thinking is always on for Opus 5.5 and Sonnet 5.5, so a turn takes longer than 30 s more often.
    this.timeoutMs = config.timeoutMs ?? (Number(process.env.CLAUDE_TIMEOUT_MS) || 120000);
    this.maxRetries = config.maxRetries ?? (Number(process.env.CLAUDE_MAX_RETRIES) || 2);

    this.client = new Anthropic({
      apiKey,
      timeout: this.timeoutMs,
      maxRetries: 0,
    });
  }

  async complete(request: AICompletionRequest): Promise<AICompletionResponse> {
    const model = request.model || this.defaultModel;
    const { system, messages } = convertMessages(request.messages);

    const params: Anthropic.Beta.MessageCreateParamsNonStreaming = {
      model,
      messages,
      // Thinking tokens count against max_tokens, so leave room for the answer.
      max_tokens: request.maxTokens ?? 16000,
      betas: [FALLBACK_BETA],
      fallbacks: "default",
    };

    if (system) {
      params.system = system;
    }

    // request.temperature is not sent: Opus 5.5 and Sonnet 5.5 sample only at
    // their defaults, and API version 2026-10-21 rejects the field on every model.

    if (request.tools && request.tools.length > 0) {
      // A forced tool_choice is a 400 on these models: offer the named tool alone, with `auto`.
      const only = forcedToolName(request.toolChoice);
      const offered = only ? request.tools.filter((tool) => tool.name === only) : [];
      params.tools = convertTools(offered.length > 0 ? offered : request.tools) as Anthropic.Beta.BetaTool[];
      if (request.toolChoice) {
        params.tool_choice = convertToolChoice(request.toolChoice);
      }
    }

    const response = await executeWithRetry(
      async () => {
        const result = await this.client.beta.messages.create(params);
        return result;
      },
      this.maxRetries,
      request.signal ?? undefined
    ).catch((error: unknown) => {
      // R-31 — the response carries a fixed message; the provider's own
      // account of the failure goes to the log, once, after the retries.
      const record = providerFailureLogRecord(this.id, error);
      if (record) console.log(JSON.stringify(record));
      throw error;
    });

    return convertResponse(response as unknown as import("./types.js").ClaudeCompletionResponse, request.requestId);
  }

  async listModels(): Promise<string[]> {
    return [...CLAUDE_MODELS];
  }

  async isAvailable(): Promise<boolean> {
    try {
      await this.client.messages.create({
        model: this.defaultModel,
        max_tokens: 1,
        messages: [{ role: "user", content: "ping" }],
      });
      return true;
    } catch {
      return false;
    }
  }
}
