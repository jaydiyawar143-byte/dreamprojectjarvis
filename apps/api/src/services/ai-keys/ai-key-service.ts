// ---------------------------------------------------------------------------
// Each user's own AI key, saved from the dashboard.
//
// `UserAIProvider` stands where the deployment's chat provider stood. A request
// from a user with a saved key uses that key and ONLY that key: a failure is
// never retried on the deployment's account, which would spend the operator's
// money. A user with no key gets the deployment's provider, if it has one.
//
// Providers and their addresses are a fixed list. A user chooses one and may
// name a model, never a URL.
// ---------------------------------------------------------------------------
import { createHash } from "node:crypto";
import {
  JarvisError,
  type AICompletionRequest,
  type AICompletionResponse,
  type IAIProvider,
} from "@jarvis/core";
import { OpenAIAdapter } from "@jarvis/ai-openai";
import { currentUserId } from "./request-user.js";

export const AI_KEY_PROVIDERS = {
  nvidia: {
    name: "NVIDIA",
    baseURL: "https://integrate.api.nvidia.com/v1",
    defaultModel: "nvidia/llama-3.3-nemotron-super-49b-v1",
  },
  openai: {
    name: "OpenAI",
    baseURL: "https://api.openai.com/v1",
    defaultModel: "gpt-4o",
  },
} as const;

export type AIKeyProviderId = keyof typeof AI_KEY_PROVIDERS;

export interface UserAIKey {
  provider: AIKeyProviderId;
  apiKey: string;
  model: string;
}

/** The encrypted store (`buildAIKeyStore`). This file never sees the cipher. */
export interface AIKeyStore {
  /** Null when nothing is saved. Throws when something is saved but unreadable. */
  read(userId: string): Promise<UserAIKey | null>;
  write(userId: string, value: UserAIKey): Promise<void>;
  remove(userId: string): Promise<void>;
}

export type AIProviderFactory = (value: UserAIKey) => IAIProvider;

const createAdapter: AIProviderFactory = ({ provider, apiKey, model }) => {
  const spec = AI_KEY_PROVIDERS[provider];
  return new OpenAIAdapter({
    id: provider,
    name: spec.name,
    apiKey,
    baseURL: spec.baseURL,
    defaultModel: model,
    timeoutMs: 45_000,
    maxRetries: 1,
    retryWithoutToolsOnToolError: true,
  });
};

const SAVE_LIMIT = 10;
const SAVE_WINDOW_MS = 10 * 60_000;

export interface AIKeyStatus {
  configured: boolean;
  provider: AIKeyProviderId | null;
  model: string | null;
  /** Whether chat works for this user without a key of their own. */
  serverProvider: boolean;
}

export class AIKeyService {
  /** One adapter per user, so each has its own circuit breaker. */
  private readonly adapters = new Map<string, { fingerprint: string; provider: IAIProvider }>();
  private readonly saves = new Map<string, number[]>();

  constructor(
    private readonly store: AIKeyStore,
    private readonly serverProvider: boolean,
    private readonly factory: AIProviderFactory = createAdapter,
    private readonly now: () => number = Date.now
  ) {}

  async status(userId: string): Promise<AIKeyStatus> {
    const saved = await this.store.read(userId).catch(() => null);
    return {
      configured: saved !== null,
      provider: saved?.provider ?? null,
      model: saved?.model ?? null,
      serverProvider: this.serverProvider,
    };
  }

  /** Saves a key only after the provider has answered a small request with it. */
  async save(userId: string, value: UserAIKey): Promise<AIKeyStatus> {
    const since = this.now() - SAVE_WINDOW_MS;
    const recent = (this.saves.get(userId) ?? []).filter((at) => at > since);
    if (recent.length >= SAVE_LIMIT) {
      throw new JarvisError("RATE_LIMITED", "Too many attempts. Try again in a few minutes.");
    }
    this.saves.set(userId, [...recent, this.now()]);

    try {
      await this.factory(value).complete({
        messages: [{ role: "user", content: "Reply with OK." }],
        maxTokens: 5,
      });
    } catch {
      // The provider's words are not repeated: they can echo the key.
      throw new JarvisError(
        "INVALID_REQUEST",
        `${AI_KEY_PROVIDERS[value.provider].name} did not accept this key and model. Check both and try again.`
      );
    }

    await this.store.write(userId, value);
    this.adapters.delete(userId);
    return this.status(userId);
  }

  async remove(userId: string): Promise<AIKeyStatus> {
    await this.store.remove(userId);
    this.adapters.delete(userId);
    return this.status(userId);
  }

  /** This user's provider, or null when they have saved no key. */
  async providerFor(userId: string): Promise<IAIProvider | null> {
    const saved = await this.store.read(userId);
    if (!saved) return null;
    const fingerprint = createHash("sha256").update(JSON.stringify(saved)).digest("hex");
    const cached = this.adapters.get(userId);
    if (cached?.fingerprint === fingerprint) return cached.provider;
    const provider = this.factory(saved);
    this.adapters.set(userId, { fingerprint, provider });
    return provider;
  }
}

export class UserAIProvider implements IAIProvider {
  constructor(
    private readonly server: IAIProvider,
    private readonly keys: AIKeyService,
    private readonly userId: () => string | undefined = currentUserId
  ) {}

  get id(): string {
    return this.server.id;
  }
  get name(): string {
    return this.server.name;
  }
  get defaultModel(): string {
    return this.server.defaultModel;
  }

  private async own(): Promise<IAIProvider | null> {
    const userId = this.userId();
    return userId ? this.keys.providerFor(userId) : null;
  }

  async complete(request: AICompletionRequest): Promise<AICompletionResponse> {
    const own = await this.own();
    if (!own) return this.server.complete(request);
    // A model id chosen for the deployment's provider means nothing here.
    return own.complete({ ...request, model: undefined });
  }

  async listModels(): Promise<string[]> {
    return ((await this.own()) ?? this.server).listModels();
  }

  async isAvailable(): Promise<boolean> {
    return ((await this.own()) ?? this.server).isAvailable();
  }
}
