// ---------------------------------------------------------------------------
// The provider chain every agent calls (R-30, D-3).
//
// OpenAI is the primary provider and the only one by default. Claude
// (@jarvis/ai-anthropic) is added AFTER it, as a fallback, only when
// CLAUDE_FALLBACK_ENABLED is exactly "true" and ANTHROPIC_API_KEY is set — the
// key is read from the environment by the adapter and nowhere else. The chain
// sends a fallback provider no model id (provider-fallback.ts), so Claude uses
// its own default model (claude-opus-5-5, or CLAUDE_DEFAULT_MODEL).
//
// Without OpenAI there is no chain at all: the stand-in answers
// AI_PROVIDER_NOT_CONFIGURED exactly as before (R-21). Claude never becomes
// the primary provider.
// ---------------------------------------------------------------------------

import { FallbackAIProvider, type IAIProvider, type ProviderChainEvent } from "@jarvis/core";
import { isAnthropicConfigured, isClaudeFallbackEnabled, isOpenAIConfigured } from "@jarvis/config";

export interface ProviderChainFactories {
  openAI: () => IAIProvider;
  claude: () => IAIProvider;
  notConfigured: () => IAIProvider;
}

export type ClaudeFallbackStatus =
  | "off" // CLAUDE_FALLBACK_ENABLED is not "true"
  | "missing_key" // switched on, but ANTHROPIC_API_KEY is empty
  | "no_primary" // switched on, but OpenAI is not configured, so there is no chain
  | "on";

export interface ProviderChainResult {
  provider: IAIProvider;
  openAIConfigured: boolean;
  claudeFallback: ClaudeFallbackStatus;
}

export function buildProviderChain(
  factories: ProviderChainFactories,
  onEvent: (event: ProviderChainEvent) => void,
  env: NodeJS.ProcessEnv = process.env
): ProviderChainResult {
  const openAIConfigured = isOpenAIConfigured(env);
  const enabled = isClaudeFallbackEnabled(env);

  let claudeFallback: ClaudeFallbackStatus = "off";
  if (enabled) {
    if (!isAnthropicConfigured(env)) claudeFallback = "missing_key";
    else if (!openAIConfigured) claudeFallback = "no_primary";
    else claudeFallback = "on";
  }

  if (!openAIConfigured) {
    return { provider: factories.notConfigured(), openAIConfigured, claudeFallback };
  }

  const providers: IAIProvider[] = [factories.openAI()];
  if (claudeFallback === "on") providers.push(factories.claude());

  return {
    provider: new FallbackAIProvider(providers, {}, { onEvent }),
    openAIConfigured,
    claudeFallback,
  };
}
