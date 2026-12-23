import { describe, expect, it, vi } from "vitest";
import express from "express";
import type { AddressInfo } from "node:net";
import type { AICompletionRequest, IAIProvider, ITokenService } from "@jarvis/core";
import { checkProductionConfig } from "@jarvis/config";
import { AIKeyService, UserAIProvider, type AIKeyStore, type UserAIKey } from "../src/services/ai-keys/ai-key-service.js";
import { currentUserId, runAsUser } from "../src/services/ai-keys/request-user.js";
import { createAiKeyRouter } from "../src/routes/ai-key.js";

const KEY: UserAIKey = { provider: "nvidia", apiKey: "nvapi-secret-123456", model: "m" };

function memoryStore(): AIKeyStore {
  const rows = new Map<string, UserAIKey>();
  return {
    read: async (id) => rows.get(id) ?? null,
    write: async (id, value) => void rows.set(id, value),
    remove: async (id) => void rows.delete(id),
  };
}

function fake(id: string, seen: AICompletionRequest[] = [], fails = false): IAIProvider {
  return {
    id,
    name: id,
    defaultModel: "server-model",
    complete: async (request) => {
      seen.push(request);
      if (fails) throw new Error(`bad key ${KEY.apiKey}`);
      return { message: { role: "assistant", content: id }, finishReason: "stop", model: id };
    },
    listModels: async () => [],
    isAvailable: async () => true,
  };
}

const ask: AICompletionRequest = { messages: [{ role: "user", content: "hi" }], model: "server-model" };

describe("a user's own AI key", () => {
  it("is used for that user only, without the server's model id", async () => {
    const seen: AICompletionRequest[] = [];
    const keys = new AIKeyService(memoryStore(), true, (v) => fake(v.provider, seen));
    await keys.save("alice", KEY);
    const provider = new UserAIProvider(fake("server"), keys);

    const alice = await runAsUser("alice", () => provider.complete(ask));
    expect(alice.model).toBe("nvidia");
    expect(seen.at(-1)?.model).toBeUndefined();
    expect((await runAsUser("bob", () => provider.complete(ask))).model).toBe("server");
    expect((await provider.complete(ask)).model).toBe("server");
  });

  it("never falls back to the server's account when the user's key fails", async () => {
    let fails = false;
    const server = fake("server");
    const spy = vi.spyOn(server, "complete");
    const store = memoryStore();
    await store.write("alice", KEY);
    fails = true;
    const keys = new AIKeyService(store, true, (v) => fake(v.provider, [], fails));
    await expect(runAsUser("alice", () => new UserAIProvider(server, keys).complete(ask))).rejects.toThrow();
    expect(spy).not.toHaveBeenCalled();
  });

  it("is not saved when the provider refuses it, and the refusal does not repeat it", async () => {
    const store = memoryStore();
    const keys = new AIKeyService(store, false, (v) => fake(v.provider, [], true));
    const error = await keys.save("alice", KEY).catch((e: Error) => e);
    expect((error as Error).message).not.toContain(KEY.apiKey);
    expect(await store.read("alice")).toBeNull();
  });

  it("goes in over HTTP and never comes back", async () => {
    const tokenService = {
      verifyAccessToken: () => ({ userId: "alice", role: "user", email: "a@b.c" }),
    } as unknown as ITokenService;
    const app = express();
    app.use(express.json());
    app.use("/ai-key", createAiKeyRouter({ tokenService, aiKeys: new AIKeyService(memoryStore(), false, (v) => fake(v.provider)) }));
    const server = app.listen(0);
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/ai-key`;
    const headers = { Authorization: "Bearer t", "Content-Type": "application/json" };
    try {
      const put = await fetch(url, { method: "PUT", headers, body: JSON.stringify({ provider: "nvidia", apiKey: KEY.apiKey }) });
      expect(put.status).toBe(200);
      const text = await (await fetch(url, { headers })).text();
      expect(text).toContain('"configured":true');
      expect(text).not.toContain(KEY.apiKey);
      const bad = await fetch(url, { method: "PUT", headers, body: JSON.stringify({ provider: "nvidia", apiKey: KEY.apiKey, baseURL: "http://x" }) });
      expect(bad.status).toBe(400);
    } finally {
      server.close();
    }
  });

  it("lets production start without a server key only when asked to and able to store keys", () => {
    const base = { NODE_ENV: "production", JWT_SECRET: "Qz7!mP2#vL9@xR4$kT8^wN3&hB6*jD1(", CORS_ORIGIN: "https://x.example" };
    const fields = (env: Record<string, string>) => checkProductionConfig({ ...base, ...env }).map((p) => p.field);
    expect(fields({})).toContain("OPENAI_API_KEY");
    expect(fields({ JARVIS_USER_AI_KEYS: "true" })).toEqual(["JARVIS_ENCRYPTION_KEY"]);
    expect(fields({ JARVIS_USER_AI_KEYS: "true", JARVIS_ENCRYPTION_KEY: "k" })).toEqual([]);
  });

  it("leaves no user outside a request", () => {
    expect(currentUserId()).toBeUndefined();
  });
});
