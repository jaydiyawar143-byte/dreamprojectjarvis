// ---------------------------------------------------------------------------
// One-time: name conversations that have no title, from their first exchange.
//
//   DATABASE_URL=<target> npx tsx scripts/backfill-titles/run.ts            # dry run
//   DATABASE_URL=<target> npx tsx scripts/backfill-titles/run.ts --execute  # write
//
// Dry run by default: it only counts and calls no model. It fills EMPTY titles
// only, so a name a user chose is never touched, and it is safe to run twice.
// With --execute each title is written by the chat model from the first user
// message and first answer (OPENAI_API_KEY needed), the same way new chats are
// named; if the model gives nothing usable, the first line is used. Message
// text is never printed.
// ---------------------------------------------------------------------------

import { generateConversationTitle, titleFromMessage } from "../../src/services/conversation-title.js";

// DATABASE_URL is read HERE, before anything imports the Prisma client or
// @jarvis/config — both load a .env file, which would otherwise satisfy the
// explicit-target check below and could silently point at the development
// database (the same guard as scripts/tenant-admin and
// scripts/s7-memory-backfill). It is handed to the client explicitly.
// PrismaClient comes from @jarvis/db, which re-exports it: @prisma/client is
// that package's dependency, not the API's, so importing it here does not
// type-check.
const explicitDatabaseUrl = process.env.DATABASE_URL;

const execute = process.argv.includes("--execute");
const unknown = process.argv.slice(2).filter((a) => a !== "--execute");
if (unknown.length > 0) {
  console.error("Unknown option. Only --execute is accepted.");
  process.exit(2);
}
if (!explicitDatabaseUrl) {
  console.error("DATABASE_URL must be set explicitly.");
  process.exit(2);
}

const { PrismaClient } = await import("@jarvis/db");
const { OpenAIAdapter } = await import("@jarvis/ai-openai");
const { isOpenAIConfigured } = await import("@jarvis/config");

const model = execute && isOpenAIConfigured() ? new OpenAIAdapter() : null;
if (execute && !model) console.warn("OPENAI_API_KEY is not set: titles will be the first line of each chat.");

const prisma = new PrismaClient({ datasources: { db: { url: explicitDatabaseUrl } } });

try {
  const untitled = await prisma.conversation.findMany({
    where: { title: null },
    select: { id: true },
  });

  let named = 0;
  let skipped = 0;
  for (const { id } of untitled) {
    const first = await prisma.message.findFirst({
      where: { conversationId: id, role: "user" },
      orderBy: { createdAt: "asc" },
      select: { content: true },
    });
    const fallback = first ? titleFromMessage(first.content) : null;
    let title = fallback;
    if (execute && model && first && fallback) {
      const answer = await prisma.message.findFirst({
        where: { conversationId: id, role: "assistant" },
        orderBy: { createdAt: "asc" },
        select: { content: true },
      });
      if (answer) {
        title = (await generateConversationTitle(model, { user: first.content, assistant: answer.content })) ?? fallback;
      }
    }
    if (!title) {
      skipped += 1;
      continue;
    }
    if (execute) {
      // `title: null` in the filter keeps this from overwriting a name set meanwhile.
      await prisma.conversation.updateMany({ where: { id, title: null }, data: { title } });
    }
    named += 1;
  }

  console.log(
    `${execute ? "Named" : "Would name"} ${named} of ${untitled.length} untitled conversations; ${skipped} left as they are (no usable first message).`
  );
  if (!execute) console.log("Dry run only. Re-run with --execute to write.");
} finally {
  await prisma.$disconnect();
}
