// Free/local brain fallback — NVIDIA, OpenRouter and Ollama behind the
// primary, each present only when its environment variable is set. The SDK
// is mocked; nothing here reaches a network or needs a real key.
import { describe, it, expect, vi, beforeEach } from "vitest";
import { FallbackAIProvider } from "@jarvis/core";

const createSpy = vi.fn();
const constructorSpy = vi.fn();

vi.mock("openai", () => {
  class FakeOpenAI {
    chat = { completions: { create: createSpy } };
    models = {
      list: async () => ({ data: [{ id: "some-model" }] }),
    };
    constructor(opts: unknown) {
      constructorSpy(opts);
    }
  }
  return { default: FakeOpenAI };
});

const { createFreeBrainFallbackProviders } = await import("../src/free-brain-fallback.js");

function okResponse(model = "some-model", content = "hi") {
  return {
    id: "resp-1",
    object: "chat.completion",
    created: 1,
    model,
    choices: [
      {
        index: 0,
        message: { role: "assistant", content },
        finish_reason: "stop",
      },
    ],
    usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
  };
}

const TOOL = {
  name: "lookup",
  description: "Look something up",
  parameters: { type: "object", properties: {} },
};

beforeEach(() => {
  createSpy.mockReset();
  constructorSpy.mockReset();
  vi.spyOn(console, "log").mockImplementation(() => {});
});

describe("free-brain fallback — opt-in by environment", () => {
  it("builds nothing when no variable is set, so behaviour is unchanged", () => {
    const { providers, warnings } = createFreeBrainFallbackProviders({});
    expect(providers).toEqual([]);
    expect(warnings).toEqual([]);
    expect(constructorSpy).not.toHaveBeenCalled();
  });

  it("treats blank keys as unset", () => {
    const { providers } = createFreeBrainFallbackProviders({
      NVIDIA_API_KEY: "   ",
      OPENROUTER_API_KEY: "",
      OLLAMA_MODEL: " ",
    });
    expect(providers).toEqual([]);
  });

  it("enables NVIDIA from its key alone, with the free endpoint and model", async () => {
    createSpy.mockResolvedValue(okResponse("nvidia/llama-3.3-nemotron-super-49b-v1"));
    const { providers } = createFreeBrainFallbackProviders({ NVIDIA_API_KEY: "nvapi-test" });

    expect(providers).toHaveLength(1);
    expect(providers[0]!.id).toBe("nvidia");
    expect(providers[0]!.defaultModel).toBe("nvidia/llama-3.3-nemotron-super-49b-v1");
    expect(constructorSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        apiKey: "nvapi-test",
        baseURL: "https://integrate.api.nvidia.com/v1",
        timeout: 45_000,
      })
    );

    const response = await providers[0]!.complete({
      messages: [{ role: "user", content: "hello" }],
      tools: [TOOL],
    });
    expect(response.message.content).toBe("hi");
    expect(response.usage).toEqual({ promptTokens: 3, completionTokens: 1, totalTokens: 4 });
    const params = createSpy.mock.calls[0]![0] as Record<string, unknown>;
    expect(params.model).toBe("nvidia/llama-3.3-nemotron-super-49b-v1");
    expect(params.tools).toHaveLength(1);
  });

  it("never inherits the primary's key or model name", () => {
    const { providers } = createFreeBrainFallbackProviders({
      OPENAI_API_KEY: "sk-primary",
      OPENAI_DEFAULT_MODEL: "gpt-4o",
      NVIDIA_API_KEY: "nvapi-test",
    });
    expect(providers[0]!.defaultModel).not.toBe("gpt-4o");
    expect(constructorSpy).toHaveBeenCalledWith(
      expect.objectContaining({ apiKey: "nvapi-test" })
    );
  });

  it("enables Ollama from a model alone, keyless, on the local endpoint", () => {
    const { providers } = createFreeBrainFallbackProviders({ OLLAMA_MODEL: "qwen2.5:7b" });
    expect(providers).toHaveLength(1);
    expect(providers[0]!.id).toBe("ollama");
    expect(providers[0]!.defaultModel).toBe("qwen2.5:7b");
    // Short timeout, no retries: a dead local Ollama must not hang chat.
    expect(constructorSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        baseURL: "http://localhost:11434/v1",
        timeout: 20_000,
      })
    );
  });

  it("orders the chain NVIDIA, OpenRouter, then Ollama", () => {
    const { providers } = createFreeBrainFallbackProviders({
      OLLAMA_MODEL: "llama3.1:8b",
      OPENROUTER_API_KEY: "sk-or-test",
      NVIDIA_API_KEY: "nvapi-test",
    });
    expect(providers.map((p) => p.id)).toEqual(["nvidia", "openrouter", "ollama"]);
    expect(providers[1]!.defaultModel).toContain(":free");
  });

  it("skips a provider whose base URL is unusable and names only the field", () => {
    const { providers, warnings } = createFreeBrainFallbackProviders({
      NVIDIA_API_KEY: "nvapi-test",
      OLLAMA_MODEL: "llama3.1:8b",
      OLLAMA_BASE_URL: "not a url",
    });
    expect(providers.map((p) => p.id)).toEqual(["nvidia"]);
    expect(warnings).toEqual(["OLLAMA_BASE_URL"]);
  });

  it("falls back to defaults on malformed numbers instead of refusing to build", () => {
    const { providers } = createFreeBrainFallbackProviders({
      NVIDIA_API_KEY: "nvapi-test",
      NVIDIA_TIMEOUT_MS: "soon",
      NVIDIA_MAX_RETRIES: "-1",
    });
    expect(providers).toHaveLength(1);
    expect(constructorSpy).toHaveBeenCalledWith(expect.objectContaining({ timeout: 45_000 }));
  });
});

describe("free-brain fallback — tool calling", () => {
  it("strips tools and rewrites tool history when the model has none", async () => {
    createSpy.mockResolvedValue(okResponse("llama3.1:8b"));
    const { providers } = createFreeBrainFallbackProviders({
      OLLAMA_MODEL: "llama3.1:8b",
      OLLAMA_TOOLS: "false",
    });

    await providers[0]!.complete({
      messages: [
        { role: "user", content: "look it up" },
        {
          role: "assistant",
          content: "",
          toolCalls: [{ id: "call-1", name: "lookup", arguments: {} }],
        },
        { role: "tool", content: "the answer", toolCallId: "call-1" },
      ],
      tools: [TOOL],
      toolChoice: "auto",
    });

    const params = createSpy.mock.calls[0]![0] as {
      tools?: unknown;
      tool_choice?: unknown;
      messages: Array<{ role: string; content: string; tool_calls?: unknown }>;
    };
    expect(params.tools).toBeUndefined();
    expect(params.tool_choice).toBeUndefined();
    expect(params.messages.map((m) => m.role)).toEqual(["user", "assistant", "user"]);
    expect(params.messages[2]!.content).toContain("the answer");
    expect(params.messages[1]!.tool_calls).toBeUndefined();
  });

  it("retries once as plain chat when the endpoint rejects tool definitions", async () => {
    createSpy
      .mockRejectedValueOnce({
        status: 400,
        error: { message: "tools are not supported by this model" },
      })
      .mockResolvedValueOnce(okResponse("some-model", "plain answer"));
    const { providers } = createFreeBrainFallbackProviders({ NVIDIA_API_KEY: "nvapi-test" });

    const response = await providers[0]!.complete({
      messages: [{ role: "user", content: "hello" }],
      tools: [TOOL],
    });

    expect(response.message.content).toBe("plain answer");
    expect(createSpy).toHaveBeenCalledTimes(2);
    expect((createSpy.mock.calls[0]![0] as Record<string, unknown>).tools).toHaveLength(1);
    expect((createSpy.mock.calls[1]![0] as Record<string, unknown>).tools).toBeUndefined();
  });

  it("does not retry a 400 that is about something else", async () => {
    createSpy.mockRejectedValue({
      status: 400,
      error: { message: "temperature must be between 0 and 2" },
    });
    const { providers } = createFreeBrainFallbackProviders({ NVIDIA_API_KEY: "nvapi-test" });

    await expect(
      providers[0]!.complete({ messages: [{ role: "user", content: "hello" }], tools: [TOOL] })
    ).rejects.toMatchObject({ code: "INVALID_REQUEST" });
    expect(createSpy).toHaveBeenCalledTimes(1);
  });

  it("parses tool calls from a fallback model that supports them", async () => {
    createSpy.mockResolvedValue({
      ...okResponse(),
      choices: [
        {
          index: 0,
          message: {
            role: "assistant",
            content: null,
            tool_calls: [
              {
                id: "call-9",
                type: "function",
                function: { name: "lookup", arguments: "{\"q\":\"x\"}" },
              },
            ],
          },
          finish_reason: "tool_calls",
        },
      ],
    });
    const { providers } = createFreeBrainFallbackProviders({ NVIDIA_API_KEY: "nvapi-test" });

    const response = await providers[0]!.complete({
      messages: [{ role: "user", content: "hello" }],
      tools: [TOOL],
    });
    expect(response.finishReason).toBe("tool_calls");
    expect(response.message.toolCalls).toEqual([
      { id: "call-9", name: "lookup", arguments: { q: "x" } },
    ]);
  });
});

describe("free-brain fallback — failure semantics", () => {
  it("names the right provider when its key is rejected, without leaking it", async () => {
    createSpy.mockRejectedValue({
      status: 401,
      error: { message: "invalid api key nvapi-secret-value" },
    });
    const { providers } = createFreeBrainFallbackProviders({ NVIDIA_API_KEY: "nvapi-secret-value" });

    const error = await providers[0]!
      .complete({ messages: [{ role: "user", content: "hello" }] })
      .catch((e: unknown) => e as Error & { code?: string });
    expect(error.code).toBe("AI_PROVIDER_AUTH_FAILED");
    expect(error.message).toContain("NVIDIA");
    expect(error.message).not.toContain("nvapi-secret-value");
    // A rejected key is permanent: the chain skips it for a cooldown.
    expect(createSpy).toHaveBeenCalledTimes(1);
  });

  it("answers through the chain when the provider ahead of it fails", async () => {
    createSpy
      .mockRejectedValueOnce({ status: 503, error: { message: "upstream down" } })
      .mockResolvedValueOnce(okResponse("llama3.1:8b", "local answer"));
    const { providers } = createFreeBrainFallbackProviders({
      NVIDIA_API_KEY: "nvapi-test",
      NVIDIA_MAX_RETRIES: "0",
      OLLAMA_MODEL: "llama3.1:8b",
    });
    const chain = new FallbackAIProvider(providers);

    const response = await chain.complete({
      messages: [{ role: "user", content: "hello" }],
      model: "gpt-4o",
    });
    expect(response.message.content).toBe("local answer");
    // The primary's model id means nothing to the fallback: it uses its own.
    const lastParams = createSpy.mock.calls.at(-1)![0] as Record<string, unknown>;
    expect(lastParams.model).toBe("llama3.1:8b");
  });
});
