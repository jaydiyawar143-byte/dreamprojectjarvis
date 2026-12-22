import OpenAI from "openai";
import type {
  IAIProvider,
  AIMessage,
  AICompletionRequest,
  AICompletionResponse,
} from "@jarvis/core";
import {
  CircuitBreaker,
  JarvisError,
  getProviderDiagnostic,
  providerFailureLogRecord,
  type CircuitTransition,
  type RetryPolicy,
} from "@jarvis/core";
import type { OpenAIAdapterConfig } from "./types.js";
import {
  convertMessages,
  convertTools,
  convertToolChoice,
  convertResponse,
} from "./message-converter.js";
import { executeWithRetry } from "./error-handler.js";

/**
 * R-27 — what the user sees while the circuit is open. Stable, and says
 * nothing about the circuit, its counts or the provider's last error.
 */
const UNAVAILABLE_MESSAGE = "The AI service is temporarily unavailable. Please try again in a moment.";

function logCircuitTransition(provider: string) {
  return (transition: CircuitTransition): void => {
    console.log(JSON.stringify({
      level: transition.to === "open" ? "warn" : "info",
      event: "ai_provider_circuit",
      provider,
      from: transition.from,
      to: transition.to,
      consecutiveFailures: transition.consecutiveFailures,
    }));
  };
}

/**
 * A model with no tool support still has to read a history that used tools
 * on the primary. Tool results become plain user text and assistant tool
 * calls are dropped, so the request stays valid OpenAI-compatible shape
 * everywhere instead of failing on `role: "tool"` alone.
 */
function withoutToolHistory(messages: AIMessage[]): AIMessage[] {
  return messages.map((message) => {
    if (message.role === "tool") {
      return { role: "user" as const, content: `[tool result] ${message.content}` };
    }
    if (message.toolCalls && message.toolCalls.length > 0) {
      const { toolCalls: _dropped, ...rest } = message;
      return { ...rest, content: message.content || "(called a tool)" };
    }
    return message;
  });
}

/**
 * Whether a classified failure is the endpoint refusing tool definitions,
 * as opposed to refusing this request for any other reason. Reads the
 * provider diagnostic (status + redacted text) the error handler attached;
 * the user-facing message never carries it (R-31).
 */
function isToolRejection(error: unknown): boolean {
  const diagnostic = getProviderDiagnostic(error);
  if (!diagnostic || diagnostic.status !== 400) return false;
  return /\b(tool|tools|function|functions|tool_choice)\b/i.test(diagnostic.message ?? "");
}

export class OpenAIAdapter implements IAIProvider {
  readonly id: string;
  readonly name: string;
  readonly defaultModel: string;

  private client: OpenAI;
  private timeoutMs: number;
  private maxRetries: number;
  private retryPolicy: Partial<Omit<RetryPolicy, "maxRetries">>;
  private supportsTools: boolean;
  private retryWithoutToolsOnToolError: boolean;
  /**
   * R-27 — one breaker per adapter instance: this key, in this process. The
   * API builds one adapter and shares it, so an outage opens it for everyone —
   * for `openDurationMs`, never for longer than a restart.
   */
  private breaker: CircuitBreaker;

  constructor(config: OpenAIAdapterConfig = {}) {
    // Free-brain fallback: an instance pointed at another endpoint is a
    // different provider. It takes its identity, key and model from its
    // config alone — never from the OPENAI_* environment, whose key would
    // be sent to a third party and whose model name means nothing there.
    const isPrimary = config.baseURL === undefined && config.id === undefined;
    this.id = config.id ?? "openai";
    this.name = config.name ?? "OpenAI";

    const apiKey = config.apiKey ?? (isPrimary ? process.env.OPENAI_API_KEY : undefined);
    if (!apiKey) {
      throw new JarvisError(
        "INVALID_REQUEST",
        isPrimary
          ? "OpenAI API key is required. Set OPENAI_API_KEY environment variable."
          : `${this.name} API key is required.`
      );
    }

    this.defaultModel =
      config.defaultModel ?? (isPrimary ? process.env.OPENAI_DEFAULT_MODEL || "gpt-4o" : "gpt-4o");
    this.timeoutMs =
      config.timeoutMs ?? (isPrimary ? Number(process.env.OPENAI_TIMEOUT_MS) || 30000 : 30000);
    this.maxRetries =
      config.maxRetries ?? (isPrimary ? Number(process.env.OPENAI_MAX_RETRIES) || 2 : 2);
    this.retryPolicy = config.retryPolicy ?? {};
    this.supportsTools = config.supportsTools ?? true;
    this.retryWithoutToolsOnToolError = config.retryWithoutToolsOnToolError ?? false;
    this.breaker = new CircuitBreaker(config.circuitBreaker, {
      onTransition: logCircuitTransition(this.id),
    });

    this.client = new OpenAI({
      apiKey,
      baseURL: config.baseURL,
      defaultHeaders: config.defaultHeaders,
      timeout: this.timeoutMs,
      maxRetries: 0,
    });
  }

  async complete(request: AICompletionRequest): Promise<AICompletionResponse> {
    const permit = this.breaker.acquire();
    if (!permit) {
      // Transient, so the agent stays in service and the next request can
      // probe once the open duration has passed.
      throw new JarvisError("AI_PROVIDER_UNAVAILABLE", UNAVAILABLE_MESSAGE, { transient: true });
    }

    try {
      const response = await this.callOnce(request, this.supportsTools);
      this.breaker.recordSuccess(permit);
      return convertResponse(
        response as import("./types.js").OpenAICompletionResponse,
        request.requestId
      );
    } catch (error) {
      // A free-tier model that rejects tool definitions would otherwise fail
      // every turn the same way, and the chain reads a 400 as a request
      // failure it must not fall back from. One plain-chat retry keeps the
      // turn alive; the tools simply do not run on this provider.
      if (
        this.retryWithoutToolsOnToolError &&
        this.supportsTools &&
        request.tools &&
        request.tools.length > 0 &&
        isToolRejection(error)
      ) {
        try {
          const response = await this.callOnce(request, false);
          this.breaker.recordSuccess(permit);
          return convertResponse(
            response as import("./types.js").OpenAICompletionResponse,
            request.requestId
          );
        } catch (retryError) {
          this.recordFailure(permit, retryError);
          throw retryError;
        }
      }
      this.recordFailure(permit, error);
      throw error;
    }
  }

  private async callOnce(
    request: AICompletionRequest,
    withTools: boolean
  ): Promise<OpenAI.ChatCompletion> {
    const model = request.model || this.defaultModel;
    const messages = withTools ? request.messages : withoutToolHistory(request.messages);

    const params: OpenAI.ChatCompletionCreateParams = {
      model,
      messages: convertMessages(messages) as OpenAI.ChatCompletionMessageParam[],
      temperature: request.temperature,
      max_tokens: request.maxTokens,
    };

    if (withTools && request.tools && request.tools.length > 0) {
      params.tools = convertTools(request.tools) as OpenAI.ChatCompletionTool[];
    }

    if (withTools && request.toolChoice) {
      params.tool_choice = convertToolChoice(request.toolChoice) as OpenAI.ChatCompletionToolChoiceOption;
    }

    return executeWithRetry(
      async () => {
        const result = await this.client.chat.completions.create(params, {
          signal: request.signal ?? undefined,
        });
        return result as OpenAI.ChatCompletion;
      },
      this.maxRetries,
      request.signal ?? undefined,
      { policy: this.retryPolicy, providerName: this.name }
    );
  }

  private recordFailure(
    permit: Parameters<CircuitBreaker["recordTransientFailure"]>[0],
    error: unknown
  ): void {
    // executeWithRetry always throws a classified JarvisError. Only a
    // transient failure counts against the provider's health.
    if ((error as JarvisError).details?.transient === true) {
      this.breaker.recordTransientFailure(permit);
    } else {
      this.breaker.recordNeutral(permit);
    }
    // R-31 — the response carries a fixed message; the provider's own
    // account of the failure goes to the log, once, after the retries.
    const record = providerFailureLogRecord(this.id, error);
    if (record) console.log(JSON.stringify(record));
  }

  async listModels(): Promise<string[]> {
    try {
      const response = await this.client.models.list();
      return response.data.map((m: { id: string }) => m.id).sort();
    } catch {
      return [this.defaultModel];
    }
  }

  async isAvailable(): Promise<boolean> {
    try {
      await this.client.models.list();
      return true;
    } catch {
      return false;
    }
  }
}
