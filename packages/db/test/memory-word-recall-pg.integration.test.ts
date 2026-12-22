// Word matching in recall(), against real PostgreSQL + pgvector.
//
// Vectors are built from basis directions, so every similarity is exact. Skips
// when the database is unreachable; point DATABASE_URL at a test database,
// never the development one (AGENTS.md).
import { config } from "dotenv";
import { resolve } from "node:path";
config({ path: resolve(process.cwd(), "../../.env") });
import { describe, it, expect, afterAll } from "vitest";
import { PrismaClient } from "@prisma/client";
import { PrismaMemoryRepository } from "../src/repositories/memory-repository.js";

const prisma = new PrismaClient();
let dbUp = false;
try {
  await prisma.$queryRaw`SELECT 1`;
  dbUp = true;
} catch {
  dbUp = false;
}

const repo = new PrismaMemoryRepository(prisma);
const STAMP = Date.now();
const userIds: string[] = [];

/** A 1536-dimensional unit vector whose similarity to QUERY is `cos`. */
function at(cos: number): number[] {
  const v = new Array<number>(1536).fill(0);
  v[0] = cos;
  v[1] = Math.sqrt(1 - cos * cos);
  return v;
}
const QUERY = at(1);

async function newUser(): Promise<string> {
  const user = await prisma.user.create({
    data: { email: `word-recall-${STAMP}-${userIds.length}@jarvis-test.local`, name: "Word recall", password: "not-a-real-password-hash", role: "VIEWER" },
  });
  userIds.push(user.id);
  return user.id;
}

async function remember(userId: string, content: string, cos: number, extra: { projectId?: string; expiresAt?: Date } = {}): Promise<void> {
  await repo.store({ userId, memories: [{ type: "PREFERENCE", content, importance: 0.5, confidence: 0.7, sourceType: "USER", embedding: at(cos), ...extra }] });
}

async function recall(userId: string, query: string, limit = 5, projectId: string | null = null): Promise<string[]> {
  const results = await repo.recall({ userId, query, embedding: QUERY, limit, minSimilarity: 0.3, projectId });
  return results.map((r) => r.memory.content);
}

afterAll(async () => {
  if (dbUp && userIds.length > 0) await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  await prisma.$disconnect();
});

describe.skipIf(!dbUp)("PrismaMemoryRepository.recall — word matching (PostgreSQL)", () => {
  it("ranks the memory that names the subject above an equally similar one", async () => {
    const user = await newUser();
    await remember(user, "User prefers long captions for Acme", 0.52);
    await remember(user, "User prefers short captions for LeadVexo", 0.5);

    expect((await recall(user, "leadvexo?"))[0]).toBe("User prefers short captions for LeadVexo");
  });

  it("finds a named memory that is not among the nearest rows", async () => {
    const user = await newUser();
    for (let i = 0; i < 25; i++) await remember(user, `User likes topic number ${i}`, 0.4);
    await remember(user, "User hosts Zentrix on a private server", 0.38);

    // limit 1 reads the four nearest rows only; the word pool is what finds it.
    expect(await recall(user, "Zentrix", 1)).toEqual(["User hosts Zentrix on a private server"]);
  });

  it("recalls just below the floor only with a word match, and never far below it", async () => {
    const user = await newUser();
    await remember(user, "User lives in Balaghat", 0.25);
    await remember(user, "User drinks tea", 0.25);
    await remember(user, "User was born in Balaghat", 0.1);

    expect(await recall(user, "Balaghat")).toEqual(["User lives in Balaghat"]);
    expect(await recall(user, "Mumbai")).toEqual([]);
  });

  it("a word match never crosses a user, a project or an expiry", async () => {
    const [alice, bob] = [await newUser(), await newUser()];
    const project = await prisma.project.create({ data: { userId: alice, name: `word-recall-${STAMP}` } });
    await remember(bob, "Zentrix belongs to bob", 0.9);
    await remember(alice, "Zentrix in the project", 0.9, { projectId: project.id });
    await remember(alice, "Zentrix expired", 0.9, { expiresAt: new Date(Date.now() - 1000) });

    expect(await recall(alice, "Zentrix")).toEqual([]);
    expect(await recall(alice, "Zentrix", 5, project.id)).toEqual(["Zentrix in the project"]);
  });

  it("treats wildcards and quotes in the message as text", async () => {
    const user = await newUser();
    await remember(user, "User drinks tea", 0.25);
    expect(await recall(user, "100% _ '; DROP TABLE \"Memory\"; -- %%%")).toEqual([]);
  });
});
