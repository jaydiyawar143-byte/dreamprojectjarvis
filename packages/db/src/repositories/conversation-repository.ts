import type { PrismaClient } from "@prisma/client";
import { Prisma } from "@prisma/client";
import type {
  AddMessageInput,
  Conversation,
  ConversationMessage,
  ConversationStorePort,
  CreateConversationInput,
} from "@jarvis/core";

// The input shapes now live beside `Conversation` in core, so the port and the
// implementation cannot drift apart. Re-exported here because `@jarvis/db`
// has always exported these names and nothing about that should change.
export type { CreateConversationInput, AddMessageInput };

/**
 * S6 — hard ceiling on one trace-message read. A request stores one user
 * message and at most one reply; the evaluator asks for ten. The ceiling only
 * guarantees that no caller can turn this read into a history scan.
 */
export const TRACE_MESSAGE_MAX_ROWS = 50;

function toConversation(row: {
  id: string;
  title: string | null;
  userId: string;
  agentId: string | null;
  projectId?: string | null;
  archivedAt?: Date | null;
  createdAt: Date;
  updatedAt: Date;
}): Conversation {
  return {
    id: row.id,
    title: row.title,
    userId: row.userId,
    agentId: row.agentId,
    projectId: row.projectId ?? null,
    archivedAt: row.archivedAt ? row.archivedAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function toMessage(row: {
  id: string;
  conversationId: string;
  role: string;
  content: string;
  metadata: unknown;
  createdAt: Date;
}): ConversationMessage {
  return {
    id: row.id,
    role: row.role as ConversationMessage["role"],
    content: row.content,
    metadata: (row.metadata as Record<string, unknown>) ?? undefined,
    createdAt: row.createdAt.toISOString(),
  };
}

export class PrismaConversationRepository implements ConversationStorePort {
  constructor(private prisma: PrismaClient) {}

  async create(input: CreateConversationInput): Promise<Conversation> {
    // Phase 14 — a conversation in a project. The project is connected by
    // (id, owner), so one that is not this user's own cannot be attached even
    // if a caller skipped its check: the create fails instead.
    if (input.projectId) {
      const row = await this.prisma.conversation.create({
        data: {
          title: input.title ?? null,
          user: { connect: { id: input.userId } },
          ...(input.agentId ? { agent: { connect: { id: input.agentId } } } : {}),
          project: { connect: { id_userId: { id: input.projectId, userId: input.userId } } },
        },
      });
      return toConversation(row);
    }

    const row = await this.prisma.conversation.create({
      data: {
        userId: input.userId,
        title: input.title ?? null,
        agentId: input.agentId ?? null,
      },
    });
    return toConversation(row);
  }

  /**
   * Phase 14 — the user's conversation with this exact title, created if they
   * have none. The memory screen keeps its requests in one such conversation,
   * so a correction has a saved USER message to point at and a confirmation
   * has a conversation to belong to.
   */
  async findOrCreateTitled(userId: string, title: string): Promise<Conversation> {
    const existing = await this.prisma.conversation.findFirst({
      where: { userId, title, projectId: null },
      orderBy: { createdAt: "asc" },
    });
    return existing ? toConversation(existing) : this.create({ userId, title });
  }

  /** Phase 14 — one saved message, only if it is in a conversation this user owns. */
  async findMessageOwned(
    userId: string,
    messageId: string
  ): Promise<(ConversationMessage & { conversationId: string }) | null> {
    const row = await this.prisma.message.findFirst({
      where: { id: messageId, conversation: { userId } },
    });
    return row ? { ...toMessage(row), conversationId: row.conversationId } : null;
  }

  async findById(conversationId: string): Promise<Conversation | null> {
    const row = await this.prisma.conversation.findUnique({
      where: { id: conversationId },
    });
    return row ? toConversation(row) : null;
  }

  async findByIdAndUserId(
    conversationId: string,
    userId: string
  ): Promise<Conversation | null> {
    const row = await this.prisma.conversation.findFirst({
      where: { id: conversationId, userId },
    });
    return row ? toConversation(row) : null;
  }

  async addMessage(input: AddMessageInput): Promise<ConversationMessage> {
    const row = await this.prisma.message.create({
      data: {
        conversationId: input.conversationId,
        role: input.role,
        content: input.content,
        metadata: input.metadata as unknown as Prisma.InputJsonValue ?? undefined,
      },
    });

    await this.prisma.conversation.update({
      where: { id: input.conversationId },
      data: { updatedAt: new Date() },
    });

    return toMessage(row);
  }

  async getMessages(conversationId: string): Promise<ConversationMessage[]> {
    const rows = await this.prisma.message.findMany({
      where: { conversationId },
      orderBy: { createdAt: "asc" },
    });
    return rows.map(toMessage);
  }

  /**
   * S6 — the messages of ONE request, for objective evaluation. Read-only.
   *
   * OWNERSHIP IS THE QUERY, not a check after it: the filter runs through
   * `Conversation.userId`, so a trace id stamped on another user's message is
   * simply not found — "not yours" and "does not exist" are the same answer.
   *
   * `metadata.traceId` must EQUAL the trace id (the chat route writes it on
   * every user and assistant message since S6 PD-2). Bounded by the window and
   * the limit; oldest first. `Message` carries no index, so this scans the
   * window — the same class of scan the chat route's `getMessages` already
   * performs on every turn. No schema change.
   */
  async findTraceMessages(
    userId: string,
    traceId: string,
    since: Date,
    limit: number
  ): Promise<ConversationMessage[]> {
    const rows = await this.prisma.message.findMany({
      where: {
        createdAt: { gte: since },
        metadata: { path: ["traceId"], equals: traceId },
        conversation: { userId },
      },
      orderBy: { createdAt: "asc" },
      take: Math.max(0, Math.min(limit, TRACE_MESSAGE_MAX_ROWS)),
    });
    return rows.map(toMessage);
  }

  /** Active conversations by default; `archived: true` lists the archived ones. */
  async listByUserId(userId: string, options: { archived?: boolean } = {}): Promise<Conversation[]> {
    const rows = await this.prisma.conversation.findMany({
      where: { userId, archivedAt: options.archived ? { not: null } : null },
      orderBy: { updatedAt: "desc" },
    });
    return rows.map(toConversation);
  }

  async setTitleIfEmpty(conversationId: string, userId: string, title: string): Promise<void> {
    await this.prisma.conversation.updateMany({
      where: { id: conversationId, userId, title: null },
      data: { title },
    });
  }

  async replaceTitleIf(conversationId: string, userId: string, expected: string, title: string): Promise<void> {
    await this.prisma.conversation.updateMany({
      where: { id: conversationId, userId, title: expected },
      data: { title },
    });
  }

  /** A name the user chose. Owner only; does not touch `updatedAt` ordering. */
  async rename(conversationId: string, userId: string, title: string): Promise<Conversation | null> {
    const result = await this.prisma.conversation.updateMany({
      where: { id: conversationId, userId },
      data: { title },
    });
    return result.count > 0 ? this.findByIdAndUserId(conversationId, userId) : null;
  }

  async setArchived(conversationId: string, userId: string, archived: boolean): Promise<Conversation | null> {
    const result = await this.prisma.conversation.updateMany({
      where: { id: conversationId, userId },
      data: { archivedAt: archived ? new Date() : null },
    });
    return result.count > 0 ? this.findByIdAndUserId(conversationId, userId) : null;
  }

  /**
   * Deletes the conversation and its messages. Memories JARVIS already saved
   * keep their own copy of what they say; only the chat itself goes.
   */
  async delete(conversationId: string, userId: string): Promise<boolean> {
    const owned = await this.prisma.conversation.findFirst({
      where: { id: conversationId, userId },
      select: { id: true },
    });
    if (!owned) return false;
    await this.prisma.$transaction([
      this.prisma.message.deleteMany({ where: { conversationId } }),
      this.prisma.conversation.deleteMany({ where: { id: conversationId, userId } }),
    ]);
    return true;
  }
}
