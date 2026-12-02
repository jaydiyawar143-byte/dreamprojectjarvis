// ---------------------------------------------------------------------------
// The provider chain: OpenAI is the primary and, by default, the only
// provider. Claude is an optional fallback AFTER OpenAI, added only when
// CLAUDE_FALLBACK_ENABLED is exactly "true" and ANTHROPIC_API_KEY is set.
// ---------------------------------------------------------------------------

import { describe, it, expect, vi } from "vitest";
import {
  FallbackAIProvider,
  JarvisError,
  type AICompletionRequest,
  type AICompletionResponse,
  type IAIProvider,
} from "@jarvis/core";
import { ClaudeAdapter } from "@jarvis/ai-anthropic";

import { buildProviderChain, type ProviderChainFactories } from "../src/services/ai-provider-chain.js";

function fakeProvider(id: string, complete?: (request: AICompletionRequest) => Promise<AICompletionResponse>): IAIProvider {
  return {
    id,
    name: id,
    defaultModel: `${id}-model`,
    complete:
      complete ??
      (async () => ({
        message: { role: "assistant", content: `from ${id}` },
        finishReason: "stop",
        model: `${id}-model`,
      })),
    listModels: async () => [`${id}-model`],
    isAvailable: async () => true,
  };
}

function factories(overrides: Partial<ProviderChainFactories> = {}) {
  const made: string[] = [];
  const result: ProviderChainFactories = {
    openAI: () => (made.push("openai"), fakeProvider("openai")),
    claude: () => (made.push("claude"), fakeProvider("claude")),
    notConfigured: () => (made.push("not-configured"), fakeProvider("not-configured")),
    ...overrides,
  };
  return { result, made };
}

const OPENAI = { OPENAI_API_KEY: "sk-openai-test" };
const ANTHROPIC = { ANTHROPIC_API_KEY: "sk-ant-test-not-real" };

function providersOf(provider: IAIProvider): string[] {
  expect(provider).toBeInstanceOf(FallbackAIProvider);
  return (provider as FallbackAIProvider).providers.map((p) => p.id);
}

describe("provider chain — Claude is off by default", () => {
  it("holds OpenAI alone when CLAUDE_FALLBACK_ENABLED is unset, even with an Anthropic key", () => {
    const { result, made } = factories();
    const chain = buildProviderChain(result, () => {}, { ...OPENAI, ...ANTHROPIC });
    expect(providersOf(chain.provider)).toEqual(["openai"]);
    expect(chain.claudeFallback).toBe("off");
    expect(made).toEqual(["openai"]);
  });

  it.each(["false", "TRUE", "1", "yes", " true"])("stays off for CLAUDE_FALLBACK_ENABLED=%j", (value) => {
    const { result } = factories();
    const chain = buildProviderChain(result, () => {}, { ...OPENAI, ...ANTHROPIC, CLAUDE_FALLBACK_ENABLED: value });
    expect(providersOf(chain.provider)).toEqual(["openai"]);
    expect(chain.claudeFallback).toBe("off");
  });
});

describe("provider chain — Claude switched on", () => {
  it("adds Claude AFTER OpenAI; OpenAI stays the primary and the chain's identity", () => {
    const { result } = factories();
    const chain = buildProviderChain(result, () => {}, { ...OPENAI, ...ANTHROPIC, CLAUDE_FALLBACK_ENABLED: "true" });
    expect(providersOf(chain.provider)).toEqual(["openai", "claude"]);
    expect(chain.provider.id).toBe("openai");
    expect(chain.provider.defaultModel).toBe("openai-model");
    expect(chain.claudeFallback).toBe("on");
  });

  it("does not add Claude without ANTHROPIC_API_KEY", () => {
    const { result, made } = factories();
    const chain = buildProviderChain(result, () => {}, { ...OPENAI, CLAUDE_FALLBACK_ENABLED: "true", ANTHROPIC_API_KEY: "  " });
    expect(providersOf(chain.provider)).toEqual(["openai"]);
    expect(chain.claudeFallback).toBe("missing_key");
    expect(made).not.toContain("claude");
  });

  it("never makes Claude the primary: without OpenAI there is only the not-configured stand-in", () => {
    const { result, made } = factories();
    const chain = buildProviderChain(result, () => {}, { ...ANTHROPIC, CLAUDE_FALLBACK_ENABLED: "true" });
    expect(chain.provider.id).toBe("not-configured");
    expect(chain.openAIConfigured).toBe(false);
    expect(chain.claudeFallback).toBe("no_primary");
    expect(made).toEqual(["not-configured"]);
  });

  it("asks OpenAI first and Claude only when OpenAI fails, without OpenAI's model id", async () => {
    const seen: Array<{ provider: string; model?: string }> = [];
    const events: string[] = [];
    const { result } = factories({
      openAI: () =>
        fakeProvider("openai", async (request) => {
          seen.push({ provider: "openai", model: request.model });
          throw new JarvisError("AI_PROVIDER_AUTH_FAILED", "rejected key");
        }),
      claude: () =>
        fakeProvider("claude", async (request) => {
          seen.push({ provider: "claude", model: request.model });
          return { message: { role: "assistant", content: "from claude" }, finishReason: "stop", model: "claude-opus-5-5" };
        }),
    });
    const chain = buildProviderChain(result, (event) => events.push(event.event), {
      ...OPENAI,
      ...ANTHROPIC,
      CLAUDE_FALLBACK_ENABLED: "true",
    });

    const response = await chain.provider.complete({ model: "gpt-test", messages: [{ role: "user", content: "Hi" }] });

    expect(response.message.content).toBe("from claude");
    expect(seen).toEqual([
      { provider: "openai", model: "gpt-test" },
      { provider: "claude", model: undefined },
    ]);
    expect(events).toContain("provider_fallback_used");
  });

  it("does not call Claude while OpenAI answers", async () => {
    const claude = vi.fn();
    const { result } = factories({ claude: () => fakeProvider("claude", claude) });
    const chain = buildProviderChain(result, () => {}, { ...OPENAI, ...ANTHROPIC, CLAUDE_FALLBACK_ENABLED: "true" });
    const response = await chain.provider.complete({ messages: [{ role: "user", content: "Hi" }] });
    expect(response.message.content).toBe("from openai");
    expect(claude).not.toHaveBeenCalled();
  });
});

describe("the real ClaudeAdapter in the chain", () => {
  it("reads its key from ANTHROPIC_API_KEY and defaults to claude-opus-5-5", () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant-test-env-only");
    vi.stubEnv("CLAUDE_DEFAULT_MODEL", "");
    try {
      const chain = buildProviderChain(
        {
          openAI: () => fakeProvider("openai"),
          claude: () => new ClaudeAdapter(),
          notConfigured: () => fakeProvider("not-configured"),
        },
        () => {},
        { ...OPENAI, ANTHROPIC_API_KEY: "sk-ant-test-env-only", CLAUDE_FALLBACK_ENABLED: "true" }
      );
      const claude = (chain.provider as FallbackAIProvider).providers[1]!;
      expect(claude.id).toBe("claude");
      expect(claude.defaultModel).toBe("claude-opus-5-5");
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
