// "mera naam … hai", from the chat turn to the stored row and back, against
// real PostgreSQL + pgvector. The model and the embeddings are scripted, so
// this proves the rules and the storage, not what a real model writes.
//
// SAFETY. DATABASE_URL is read BEFORE anything imports the Prisma client (which
// loads packages/db/.env on import), so only an explicitly given database is
// ever used. Skips without one.
import { describe, it, expect, afterAll } from "vitest";
import { memorySearchText, type IAIProvider, type IEmbeddingProvider } from "@jarvis/core";
import { MemoryExtractionService } from "../src/memory-extraction-service.js";

const EXPLICIT_DATABASE_URL = process.env.DATABASE_URL;
type Db = typeof import("@jarvis/db");
let db: Db | null = null;
let prisma: InstanceType<Db["PrismaClient"]> | null = null;
let dbUp = false;
if (EXPLICIT_DATABASE_URL) {
  db = await import("@jarvis/db");
  prisma = new db.PrismaClient();
  try {
    await prisma.$queryRaw`SELECT 1`;
    dbUp = true;
  } catch {
    dbUp = false;
  }
}

const STAMP = Date.now();
const userIds: string[] = [];
const vector = Array.from({ length: 1536 }, (_, i) => (i === 0 ? 1 : 0));
const embeddingProvider: IEmbeddingProvider = {
  id: "hindi-embeddings",
  name: "Hindi embeddings",
  dimensions: 1536,
  embed: async ({ input }) => ({ embeddings: (Array.isArray(input) ? input : [input]).map(() => vector), model: "scripted" }),
  isAvailable: async () => true,
};

/** One chat turn: the user's message, and what the extraction model answers with. */
async function say(message: string, modelContent: string): Promise<{ userId: string; contents: string[] }> {
  const store = new db!.PrismaMemoryRepository(prisma!);
  const user = await prisma!.user.create({
    data: { email: `hindi-name-${STAMP}-${userIds.length}@jarvis-test.local`, name: "Hindi name", password: "not-a-real-password-hash", role: "VIEWER" },
  });
  userIds.push(user.id);
  const aiProvider: IAIProvider = {
    id: "hindi-model",
    name: "Hindi model",
    defaultModel: "scripted",
    complete: async () => ({
      message: { role: "assistant", content: JSON.stringify({ candidates: [{ type: "FACT", content: modelContent, summary: modelContent, importance: 0.9, confidence: 1, source: "M1", evidence: message }] }) },
      finishReason: "stop",
      model: "scripted",
    }),
    listModels: async () => ["scripted"],
    isAvailable: async () => true,
  };
  const service = new MemoryExtractionService({ aiProvider, store, embeddingProvider, maxRetries: 0 });
  await service.extract({ userId: user.id, conversationId: "conv-1", messages: [{ role: "user", content: message, messageId: "msg-1" }, { role: "assistant", content: "Theek hai." }] });
  const { memories } = await store.list({ userId: user.id });
  return { userId: user.id, contents: memories.map((m) => m.content) };
}

afterAll(async () => {
  if (prisma && dbUp && userIds.length > 0) await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  await prisma?.$disconnect();
});

describe.skipIf(!dbUp)("the user's name in Hindi and Hinglish (PostgreSQL)", () => {
  it.each([
    ["mera naam Sirish hai", "User's name is Sirish", "User's name is Sirish"],
    ["मेरा नाम सिरीष है", "User's name is सिरीष", "User's name is सिरीष"],
    // The model wrote the name in another script, or the claim in Hindi: the user's own word is kept.
    ["मेरा नाम सिरीष है", "User's name is Sirish", "User's name is सिरीष"],
    ["mera naam Sirish hai", "User ka naam Shirish hai", "User's name is Sirish"],
  ])("%s (model: %s) is stored and found again", async (message, modelContent, stored) => {
    const { userId, contents } = await say(message, modelContent);
    expect(contents).toEqual([stored]);

    const found = await new db!.PrismaMemoryRepository(prisma!).recall({ userId, query: memorySearchText("mera naam kya hai"), embedding: vector, limit: 5, minSimilarity: 0.3 });
    expect(found.map((r) => r.memory.content)).toEqual([stored]);
  });

  it.each([
    ["mera naam Sirish hai, yaad mat rakhna", "User's name is Sirish"],
    ["मेरा नाम सिरीष है, याद मत रखना", "User's name is सिरीष"],
    ["mera naam kya hai", "User's name is kya"],
    ["mera naam Sirish hai", "User lives in Mumbai"],
  ])("%s (model: %s) stores nothing", async (message, modelContent) => {
    expect((await say(message, modelContent)).contents).toEqual([]);
  });
});
