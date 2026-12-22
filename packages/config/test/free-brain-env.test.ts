// Free/local brain fallback variables at startup. They are plain optional
// strings in the schema: the provider factory validates what it uses, and a
// malformed optional value must not stop the API booting over a fallback.
import { describe, it, expect, vi, afterEach } from "vitest";

const DEVELOPMENT = {
  NODE_ENV: "development",
  DATABASE_URL: "postgresql://user:password@localhost:5432/jarvis?schema=public",
  JWT_SECRET: "test-jwt-secret-at-least-32-characters-long",
  CORS_ORIGIN: "http://localhost:3000",
};

async function loadServerEnv(env: Record<string, string | undefined>) {
  vi.resetModules();
  for (const [name, value] of Object.entries(env)) {
    vi.stubEnv(name, value);
  }
  const { getServerEnv } = await import("../src/index.js");
  return getServerEnv();
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("free-brain fallback environment", () => {
  it("starts with none of the fallback variables set", async () => {
    const env = await loadServerEnv({ ...DEVELOPMENT });
    expect(env.NVIDIA_API_KEY).toBeUndefined();
    expect(env.OPENROUTER_API_KEY).toBeUndefined();
    expect(env.OLLAMA_MODEL).toBeUndefined();
  });

  it("passes configured values through for the provider factory", async () => {
    const env = await loadServerEnv({
      ...DEVELOPMENT,
      NVIDIA_API_KEY: "nvapi-test",
      NVIDIA_MODEL: "nvidia/llama-3.3-nemotron-super-49b-v1",
      OLLAMA_MODEL: "llama3.1:8b",
      OLLAMA_TOOLS: "false",
    });
    expect(env.NVIDIA_API_KEY).toBe("nvapi-test");
    expect(env.OLLAMA_MODEL).toBe("llama3.1:8b");
    expect(env.OLLAMA_TOOLS).toBe("false");
  });

  it("starts even when a fallback value is malformed", async () => {
    const env = await loadServerEnv({
      ...DEVELOPMENT,
      OLLAMA_MODEL: "llama3.1:8b",
      OLLAMA_BASE_URL: "not a url",
      NVIDIA_TIMEOUT_MS: "soon",
    });
    expect(env.OLLAMA_BASE_URL).toBe("not a url");
  });
});
