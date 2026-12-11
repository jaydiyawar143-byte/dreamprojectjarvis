// ---------------------------------------------------------------------------
// n8n Phase B.1 — workflow metadata in the repository and its migration.
//
// NO DATABASE. The Prisma client is a fake that records what it was asked, so
// these pin the SHAPE of the reads and writes. That the migration applies and
// the columns hold data has not been proven against PostgreSQL by this file.
// ---------------------------------------------------------------------------

import { readFileSync, readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { Prisma } from "@prisma/client";
import { PrismaN8nRepository } from "../src/repositories/n8n-repository.js";

const row = (over: Record<string, unknown> = {}) => ({
  id: "wf-1",
  userId: "user-a",
  name: "Invoice reminder",
  webhookPath: "hook",
  isActive: true,
  createdAt: new Date(0),
  description: null,
  inputContract: null,
  ...over,
});

function repoOver(found: ReturnType<typeof row> | null, updated = 1) {
  const calls: Array<{ method: string; args: any }> = [];
  const record = <T>(method: string, answer: T) => async (args: unknown) => {
    calls.push({ method, args });
    return answer;
  };
  const prisma = {
    n8nWorkflow: {
      findFirst: record("findFirst", found),
      findMany: record("findMany", found ? [found] : []),
      updateMany: record("updateMany", { count: updated }),
    },
  };
  return { repo: new PrismaN8nRepository(prisma as never), calls };
}

const contract = { source: "declared" as const, fields: [{ name: "email", type: "string" as const, required: true }] };

describe("reading a workflow's metadata", () => {
  it("returns the stored description and contract", async () => {
    const { repo } = repoOver(row({ description: "Chases invoices", inputContract: contract }));
    expect(await repo.findWorkflowForUser("user-a", "wf-1")).toMatchObject({ description: "Chases invoices", inputContract: contract });
    expect((await repo.listWorkflowsForUser("user-a"))[0]).toMatchObject({ description: "Chases invoices", inputContract: contract });
  });

  it("reads a row from before the columns as having neither", async () => {
    const { repo } = repoOver(row());
    expect(await repo.findWorkflowForUser("user-a", "wf-1")).toMatchObject({ description: null, inputContract: null });
  });
});

describe("writing a workflow's metadata", () => {
  it("is ONE update scoped by the owner and the id together", async () => {
    const { repo, calls } = repoOver(row());
    expect(await repo.updateWorkflowMetadata("user-a", "wf-1", { description: "d", inputContract: contract })).toBe(true);
    expect(calls).toEqual([{ method: "updateMany", args: { where: { id: "wf-1", userId: "user-a" }, data: { description: "d", inputContract: contract } } }]);
  });

  it("changes only what is named, and clears with a database NULL", async () => {
    const { repo, calls } = repoOver(row());
    await repo.updateWorkflowMetadata("user-a", "wf-1", { description: null });
    await repo.updateWorkflowMetadata("user-a", "wf-1", { inputContract: null });
    expect(calls[0]!.args.data).toEqual({ description: null });
    expect(calls[1]!.args.data).toEqual({ inputContract: Prisma.DbNull });
  });

  it("says false when no row of this user's matched", async () => {
    const { repo } = repoOver(null, 0);
    expect(await repo.updateWorkflowMetadata("user-b", "wf-1", { description: "x" })).toBe(false);
  });
});

describe("the migration", () => {
  const migrations = new URL("../prisma/migrations/", import.meta.url);
  const mine = readdirSync(migrations).filter((name) => name.endsWith("_phaseb1_n8n_workflow_metadata"));

  it("is one additive step: two nullable columns and nothing else", () => {
    expect(mine).toHaveLength(1);
    const sql = readFileSync(new URL(`${mine[0]}/migration.sql`, migrations), "utf8")
      .split("\n")
      .filter((line) => line.trim() && !line.trim().startsWith("--"))
      .join("\n");
    expect(sql).toBe('ALTER TABLE "N8nWorkflow" ADD COLUMN     "description" TEXT,\nADD COLUMN     "input_contract" JSONB;');
  });

  it("is declared in the schema the same way", () => {
    const schema = readFileSync(new URL("../prisma/schema.prisma", import.meta.url), "utf8");
    const model = schema.slice(schema.indexOf("model N8nWorkflow {"));
    const body = model.slice(0, model.indexOf("\n}"));
    expect(body).toMatch(/\n\s+description\s+String\?\s*\n/);
    expect(body).toMatch(/\n\s+inputContract\s+Json\?\s+@map\("input_contract"\)/);
  });
});
