// ---------------------------------------------------------------------------
// Proposals — storage for the proposals JARVIS made, scoped to their owner.
//
// Every read and write names the owner beside the id: a proposal id alone
// never finds a row, so no caller can reach another person's proposal by
// guessing one.
// ---------------------------------------------------------------------------

import type { Prisma, PrismaClient } from "@prisma/client";

export interface ProposalRow {
  id: string;
  reference: string;
  clientName: string;
  document: Record<string, unknown>;
  createdAt: Date;
}

export interface ProposalSummaryRow {
  id: string;
  reference: string;
  clientName: string;
  /** The total as it was priced, for the list. */
  total: string;
  createdAt: Date;
}

function asObject(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

export class PrismaProposalRepository {
  constructor(private readonly prisma: PrismaClient) {}

  async create(userId: string, input: { reference: string; clientName: string; document: Record<string, unknown> }): Promise<ProposalRow> {
    const row = await this.prisma.proposal.create({
      data: {
        userId,
        reference: input.reference,
        clientName: input.clientName,
        document: input.document as Prisma.InputJsonValue,
      },
    });
    return { id: row.id, reference: row.reference, clientName: row.clientName, document: asObject(row.document), createdAt: row.createdAt };
  }

  async list(userId: string, limit: number): Promise<ProposalSummaryRow[]> {
    const rows = await this.prisma.proposal.findMany({
      where: { userId },
      orderBy: { createdAt: "desc" },
      take: Math.min(Math.max(1, Math.floor(limit)), 100),
      select: { id: true, reference: true, clientName: true, createdAt: true, document: true },
    });
    return rows.map((r) => {
      const total = asObject(r.document).total;
      return { id: r.id, reference: r.reference, clientName: r.clientName, createdAt: r.createdAt, total: typeof total === "string" ? total : "" };
    });
  }

  async get(userId: string, id: string): Promise<ProposalRow | null> {
    const row = await this.prisma.proposal.findFirst({ where: { id, userId } });
    if (!row) return null;
    return { id: row.id, reference: row.reference, clientName: row.clientName, document: asObject(row.document), createdAt: row.createdAt };
  }
}
