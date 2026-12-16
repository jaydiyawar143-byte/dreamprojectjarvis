import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

type Report = {
  mockLoaded: true;
  constructed: number;
  queryCalls: number;
  disconnectCalls: number;
  disconnectAfterQuery: boolean[];
};

const report: Report = {
  mockLoaded: true,
  constructed: 0,
  queryCalls: 0,
  disconnectCalls: 0,
  disconnectAfterQuery: [],
};

function save(): void {
  const p = process.env.JARVIS_TEST_GUARD_MOCK_REPORT;
  if (!p || p.trim().length === 0) return;
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, JSON.stringify(report), "utf8");
}

save();

function unexpected(name: string): never {
  throw new Error(`JARVIS_TEST_UNEXPECTED_PRISMA_USE:${name}`);
}

export class PrismaClient {
  constructor(_opts?: unknown) {
    report.constructed += 1;
    save();
  }

  async $queryRaw(..._args: unknown[]): Promise<unknown> {
    report.queryCalls += 1;
    save();
    if (process.env.JARVIS_TEST_GUARD_MOCK_MODE === "unreachable") {
      throw new Error("JARVIS_TEST_CONNECT_FAILED");
    }
    return 1;
  }

  async $disconnect(): Promise<void> {
    report.disconnectCalls += 1;
    report.disconnectAfterQuery.push(report.queryCalls > 0);
    save();
  }

  user = new Proxy({}, { get: (_t, prop) => { if (prop === "then") return undefined; return () => unexpected(`user.${String(prop)}`); } });
  n8nWorkflow = new Proxy({}, { get: (_t, prop) => { if (prop === "then") return undefined; return () => unexpected(`n8nWorkflow.${String(prop)}`); } });
  n8nExecution = new Proxy({}, { get: (_t, prop) => { if (prop === "then") return undefined; return () => unexpected(`n8nExecution.${String(prop)}`); } });
  $executeRaw = async (..._args: unknown[]) => unexpected("$executeRaw");
  $executeRawUnsafe = async (..._args: unknown[]) => unexpected("$executeRawUnsafe");
  $queryRawUnsafe = async (..._args: unknown[]) => unexpected("$queryRawUnsafe");
}

export default { PrismaClient };
