// UEE Phase 1D — who may read the capability diagnostics, on REAL PostgreSQL.
//
// The operator command writes the Organizations, the memberships and the
// owner of the `deployment` connection exactly as an operator would; the real
// PrismaTenantRepository and the real SharedConnectionAccess answer; the real
// CapabilityDiagnosticsService decides. The only doubles are the capability
// report and the catalogue behind it, which hold no tenant data.
//
// What it proves that the in-memory suites cannot:
//   1. the writer accepts `deployment/capabilities` and records its owner;
//   2. an owner and an admin of the owning Organization are answered, and a
//      member, a viewer, an owner of ANOTHER Organization and an account-wide
//      OWNER with no membership are not;
//   3. while the connection is unassigned, everyone — the platform owner and
//      the Organization's own owner included — is refused;
//   4. a role changed or a member removed is reflected on the very next call.
//
// SAFETY. DATABASE_URL is read BEFORE anything imports the Prisma client. The
// suite runs only against an explicitly supplied, separate test database —
// never the development (5432) or deployment (5433) one. Everything it creates
// is removed afterwards. With no database it is reported as skipped (CI fails
// on a skipped database test); with JARVIS_REQUIRE_POSTGRES=1 a missing or
// unreachable database FAILS it.
import { describe, it, expect, beforeAll, afterAll } from "vitest";

const EXPLICIT_DATABASE_URL = process.env.DATABASE_URL;
const SAFE_TARGET = !!EXPLICIT_DATABASE_URL && !/:(?:5432|5433)\//.test(EXPLICIT_DATABASE_URL);
const REQUIRED = process.env.JARVIS_REQUIRE_POSTGRES === "1";

type Db = typeof import("@jarvis/db");
type Client = InstanceType<Db["PrismaClient"]>;

let db: Db | null = null;
let prisma: Client | null = null;
let diag: typeof import("../src/services/capabilities/diagnostics-service.js") | null = null;
let access: typeof import("../src/services/tenancy/shared-connection-access.js") | null = null;
let dbUp = false;
if (SAFE_TARGET) {
  db = await import("@jarvis/db");
  diag = await import("../src/services/capabilities/diagnostics-service.js");
  access = await import("../src/services/tenancy/shared-connection-access.js");
  prisma = new db.PrismaClient();
  try {
    await prisma.$queryRaw`SELECT 1`;
    dbUp = true;
  } catch {
    dbUp = false;
  }
}

let lease: import("./helpers/shared-connection-lock.js").SharedConnectionLease | null = null;

const STAMP = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
const PEOPLE = ["operator", "owner", "admin", "member", "viewer", "foreignOwner", "platformOwner"] as const;
type Person = (typeof PEOPLE)[number];
const ids = Object.fromEntries(PEOPLE.map((p) => [p, ""])) as Record<Person, string>;
const userIds: string[] = [];
const tenantIds: string[] = [];
let ORG = "";
let OTHER = "";

const operator = async (command: Parameters<Db["runTenantAdminCommand"]>[1]) => {
  const result = await db!.runTenantAdminCommand(prisma!, command, { actorUserId: ids.operator, execute: true });
  if (!result.ok) throw new Error(`${command.verb} refused: ${result.code}`);
  return result;
};

function service() {
  const audits: unknown[] = [];
  const tools = { getAll: () => [] };
  const instance = new diag!.CapabilityDiagnosticsService({
    access: new access!.SharedConnectionAccess(new db!.PrismaTenantRepository(prisma!)),
    capabilities: {
      report: async () => ({
        summary: { total: 0, executable: 0, requiresConfirmation: 0, unavailable: 0, planned: 0 },
        capabilities: [], integrations: [], general: [],
      }),
    },
    catalogue: {
      catalogue: async () => ({
        forUser: "", available: [], unavailable: [], rejected: [],
        sandbox: { status: "unavailable" as const, reason: "sandbox_not_exposed" as const }, degraded: [],
      }),
    },
    tools,
    registeredAgentIds: () => [],
    declaredPolicies: () => [],
    audit: { log: async (entry) => void audits.push(entry) },
  });
  return { instance, audits };
}

const ask = async (person: Person) => service().instance.run(ids[person]);

beforeAll(async () => {
  if (!SAFE_TARGET && !REQUIRED) return;
  if (!dbUp) throw new Error("These security tests need a separate PostgreSQL test database, and none could be reached.");
  lease = await (await import("./helpers/shared-connection-lock.js")).holdSharedConnection("deployment/capabilities");
  const taken = await prisma!.automationConnectorOwner.findUnique({
    where: { providerId_connector: { providerId: "deployment", connector: "capabilities" } },
  });
  if (taken) throw new Error("deployment/capabilities is already assigned on this database — run this suite against a fresh test database");
  for (const person of PEOPLE) {
    const user = await prisma!.user.create({
      data: {
        email: `uee1d-${person}-${STAMP}@jarvis-test.local`, name: person, password: "not-a-real-password-hash",
        // An account-wide OWNER, with no membership anywhere: must still be refused.
        role: person === "platformOwner" ? "OWNER" : "MEMBER",
      },
    });
    ids[person] = user.id;
    userIds.push(user.id);
  }
  ORG = String((await operator({ verb: "create-tenant", name: `UEE1D Org ${STAMP}`, ownerUserId: ids.owner })).detail.tenantId);
  OTHER = String((await operator({ verb: "create-tenant", name: `UEE1D Other ${STAMP}`, ownerUserId: ids.foreignOwner })).detail.tenantId);
  tenantIds.push(ORG, OTHER);
  await operator({ verb: "add-member", tenantId: ORG, userId: ids.admin, role: "admin" });
  await operator({ verb: "add-member", tenantId: ORG, userId: ids.member, role: "member" });
  await operator({ verb: "add-member", tenantId: ORG, userId: ids.viewer, role: "viewer" });
});

afterAll(async () => {
  if (prisma) {
    await prisma.automationConnectorOwner.deleteMany({ where: { tenantId: { in: tenantIds } } }).catch(() => undefined);
    await prisma.tenant.deleteMany({ where: { id: { in: tenantIds } } }).catch(() => undefined);
    await prisma.auditLog.deleteMany({ where: { userId: { in: userIds } } }).catch(() => undefined);
    await prisma.user.deleteMany({ where: { id: { in: userIds } } }).catch(() => undefined);
    await prisma.$disconnect();
  }
  await lease?.release().catch(() => undefined);
});

describe.skipIf(!SAFE_TARGET && !REQUIRED)("UEE 1D — capability diagnostics authorization, on PostgreSQL", () => {
  it("1. refuses everyone while the connection has no owner — the Organization's owner and a platform owner included", async () => {
    for (const person of PEOPLE.filter((p) => p !== "operator")) {
      expect(await ask(person), person).toMatchObject({ ok: false, status: 403, code: "NOT_AVAILABLE" });
    }
  });

  it("2. the writer records deployment/capabilities, and then only the owning Organization's owner and admin are answered", async () => {
    const result = await operator({ verb: "assign-connector", providerId: "deployment", connector: "capabilities", tenantId: ORG });
    expect(result).toMatchObject({ ok: true, executed: true });

    expect(await ask("owner")).toMatchObject({ ok: true });
    expect(await ask("admin")).toMatchObject({ ok: true });

    for (const person of ["member", "viewer", "foreignOwner", "platformOwner"] as const) {
      expect(await ask(person), person).toMatchObject({ ok: false, status: 403, code: "NOT_AVAILABLE" });
    }
  });

  it("3. every refusal is the same fixed answer and names no Organization", async () => {
    const answers = await Promise.all((["member", "viewer", "foreignOwner", "platformOwner"] as const).map(ask));
    const bodies = new Set(answers.map((a) => JSON.stringify(a)));
    expect(bodies.size).toBe(1);
    expect([...bodies][0]).not.toContain(ORG);
    expect([...bodies][0]).not.toContain(OTHER);
  });

  it("4. a changed or removed membership applies to the next call", async () => {
    await operator({ verb: "set-role", tenantId: ORG, userId: ids.admin, role: "viewer" });
    expect(await ask("admin")).toMatchObject({ ok: false, status: 403 });
    await operator({ verb: "set-role", tenantId: ORG, userId: ids.member, role: "admin" });
    expect(await ask("member")).toMatchObject({ ok: true });
    await operator({ verb: "remove-member", tenantId: ORG, userId: ids.member });
    expect(await ask("member")).toMatchObject({ ok: false, status: 403 });
  });

  it("5. an authorized call writes one audit row of counts, and unassigning closes it for everyone again", async () => {
    const { instance, audits } = service();
    expect(await instance.run(ids.owner, "trace-pg")).toMatchObject({ ok: true });
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ userId: ids.owner, action: "capabilities.diagnostics", traceId: "trace-pg" });

    await operator({ verb: "unassign-connector", providerId: "deployment", connector: "capabilities" });
    expect(await ask("owner")).toMatchObject({ ok: false, status: 403 });
  });
});
