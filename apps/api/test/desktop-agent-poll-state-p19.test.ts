// ---------------------------------------------------------------------------
// Phase 19.6 — a held poll answers with the state as it is when it answers.
//
// A poll is held up to 20 seconds for a command. Its answer used to be built
// from the grant read when the poll ARRIVED, so a person who pressed Stop or
// Revoke on the page during the hold left the computer believing it was still
// controlled until the next poll.
//
// The real service, requests signed as the agent signs them, and every answer's
// signature verified. The store here is in memory and keeps the repository's
// rules that matter: revoking ends the grant and expires what is waiting,
// and a command is claimed only under an active grant.
// ---------------------------------------------------------------------------

import { beforeEach, describe, expect, it, vi } from "vitest";
import { generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import {
  DESKTOP_AGENT_CURRENT_VERSION,
  DESKTOP_AGENT_HEADERS,
  DESKTOP_PROTOCOL_VERSION,
  computeParamsHash,
  desktopApprovalParams,
  desktopRequestCanonical,
  desktopResponseCanonical,
  sha256Hex,
  signDesktopCanonical,
  verifyDesktopCanonical,
} from "@jarvis/core";
import { loadDesktopAgentConfig } from "../src/services/desktop/config.js";
import { DesktopControlService } from "../src/services/desktop/desktop-control-service.js";

const signing = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const loaded = loadDesktopAgentConfig({
  DESKTOP_AGENT_ENABLED: "true",
  DESKTOP_AGENT_COMMAND_SIGNING_KEY: signing.privateKey.export({ format: "der", type: "pkcs8" }).toString("base64"),
  DESKTOP_AGENT_MIN_WINDOWS_BUILD: "26100",
} as NodeJS.ProcessEnv);
if (!loaded.enabled) throw new Error(loaded.reason);
const config = loaded.config;

const deviceKey = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const DEVICE = randomUUID();
const GRANT = randomUUID();
const OWNER = "owner-1";
const HOLD_MS = 2_000;
const CLICK = { action: "desktop.input.click", x: 10, y: 20, button: "left" } as const;

function world() {
  const device = {
    id: DEVICE,
    userId: OWNER,
    tenantId: "org-one",
    publicKey: deviceKey.publicKey.export({ format: "der", type: "spki" }).toString("base64"),
    status: "active" as "active" | "revoked",
  };
  const grant = { id: GRANT, status: "active", scope: [CLICK.action], expiresAt: new Date(Date.now() + 15 * 60_000), lastContactAt: new Date() };
  const commands: Array<{ id: string; status: string; resultCode: string | null }> = [];
  const nonces = new Set<string>();
  /** What a test does at the moment a command has just been claimed. */
  const hooks: { afterClaim?: () => Promise<void> } = {};

  const endGrant = () => {
    const wasActive = grant.status === "active";
    grant.status = "ended";
    for (const command of commands) if (command.status === "issued") command.status = "expired";
    return wasActive;
  };

  const store = {
    findDevice: vi.fn(async () => ({ ...device })),
    activeGrant: vi.fn(async () => (grant.status === "active" ? { ...grant } : null)),
    pollGrant: vi.fn(async () => ({ grant: grant.status === "active" ? { ...grant } : null, ended: null, expired: [] })),
    touchDevice: vi.fn(async () => undefined),
    touchGrant: vi.fn(async () => true),
    endGrant: vi.fn(async () => ({ ended: endGrant(), expired: [] })),
    revokeDevice: vi.fn(async () => {
      device.status = "revoked";
      endGrant();
      return { revoked: true, expired: [] };
    }),
    claimNextCommand: vi.fn(async () => {
      const next = grant.status === "active" ? commands.find((c) => c.status === "issued") : undefined;
      if (!next) return null;
      next.status = "delivered";
      const now = Date.now();
      const claimed = {
        command: {
          id: next.id,
          grantId: GRANT,
          action: CLICK.action,
          paramsHash: computeParamsHash(desktopApprovalParams(CLICK, DEVICE)),
          requiresHello: false,
          issuedAt: new Date(now),
          expiresAt: new Date(now + 30_000),
        },
        sealed: JSON.stringify(CLICK),
      };
      await hooks.afterClaim?.();
      return claimed;
    }),
    completeCommand: vi.fn(async (input: { commandId: string; status: string; resultCode: string | null }) => {
      const command = commands.find((c) => c.id === input.commandId && c.status === "delivered");
      if (!command) return null;
      command.status = input.status;
      command.resultCode = input.resultCode;
      return { ...command, executionId: "execution-1" };
    }),
    consumeNonce: vi.fn(async (input: { scope: string; nonceHash: string }) => {
      const key = `${input.scope}:${input.nonceHash}`;
      if (nonces.has(key)) return false;
      nonces.add(key);
      return true;
    }),
  };
  const journal = { begin: vi.fn(), markSucceeded: vi.fn(async () => null), markFailed: vi.fn(async () => null), markUnknown: vi.fn() };
  const service = new DesktopControlService({
    store: store as never,
    memberships: { findMembership: vi.fn(async () => ({ role: "owner" })), listMemberships: vi.fn() } as never,
    approvals: {} as never,
    journal: journal as never,
    sealer: { unseal: (sealed: string) => sealed } as never,
    audit: { log: vi.fn(async () => undefined) },
    slots: {} as never,
    config,
    pollHoldMs: HOLD_MS,
    pollIntervalMs: 20,
  });
  const issue = () => commands.push({ id: randomUUID(), status: "issued", resultCode: null });
  return { service, store, journal, device, grant, commands, hooks, issue };
}

/** One poll, signed as the agent signs it; the answer's signature is checked. */
async function poll(service: DesktopControlService, grantId: string | null = GRANT, nonce = randomBytes(18).toString("base64url")) {
  const raw = Buffer.from(
    JSON.stringify({ version: DESKTOP_PROTOCOL_VERSION, agentInstanceId: randomUUID(), agentVersion: DESKTOP_AGENT_CURRENT_VERSION, windowsBuild: 26100, grantId }),
    "utf8"
  );
  const path = "/api/v1/desktop-agent/poll";
  const parts = { method: "POST", path, timestamp: String(Date.now()), nonce, device: DEVICE, bodySha256: sha256Hex(raw) };
  const started = Date.now();
  const response = await service.handleAgent("poll", {
    method: "POST",
    path,
    headers: {
      [DESKTOP_AGENT_HEADERS.version]: DESKTOP_PROTOCOL_VERSION,
      [DESKTOP_AGENT_HEADERS.device]: DEVICE,
      [DESKTOP_AGENT_HEADERS.timestamp]: parts.timestamp,
      [DESKTOP_AGENT_HEADERS.nonce]: nonce,
      [DESKTOP_AGENT_HEADERS.bodySha256]: parts.bodySha256,
      [DESKTOP_AGENT_HEADERS.signature]: signDesktopCanonical(deviceKey.privateKey, desktopRequestCanonical(parts)),
    },
    rawBody: raw,
    source: "test",
  });
  const canonical = desktopResponseCanonical({ requestNonce: nonce, status: response.status, bodySha256: sha256Hex(Buffer.from(JSON.stringify(response.body), "utf8")) });
  expect(verifyDesktopCanonical(config.serverPublicKey, canonical, response.headers[DESKTOP_AGENT_HEADERS.responseSignature])).toBe(true);
  return { status: response.status, body: response.body as any, ms: Date.now() - started };
}

/** Waits until the poll is inside its hold, then does what the page would. */
const duringHold = async <T>(held: Promise<T>, act: () => Promise<unknown>): Promise<T> => {
  await new Promise((resolve) => setTimeout(resolve, 100));
  await act();
  return held;
};

const ENDED = { grantId: GRANT, status: "ended", expiresAt: 0 };

let w: ReturnType<typeof world>;
beforeEach(() => {
  w = world();
});

describe("Phase 19.6 — an active device", () => {
  it("is answered active, with the waiting command", async () => {
    w.issue();
    const answer = await poll(w.service);
    expect(answer.status).toBe(200);
    expect(answer.body.grant).toEqual({ grantId: GRANT, status: "active", expiresAt: w.grant.expiresAt.getTime() });
    expect(answer.body.command).toMatchObject({ action: CLICK.action, deviceId: DEVICE, grantId: GRANT });
    expect(w.store.touchGrant).toHaveBeenCalledTimes(1);
  });

  it("is held for its full time when nothing happens, and answered active", async () => {
    const answer = await poll(w.service);
    expect(answer.body.grant.status).toBe("active");
    expect(answer.body.command).toBeNull();
    expect(answer.ms).toBeGreaterThanOrEqual(HOLD_MS - 50);
  });
});

describe("Phase 19.6 — stopped from the page", () => {
  it("answers the held poll at once, and says ended", async () => {
    const answer = await duringHold(poll(w.service), () => w.service.endSession(OWNER, DEVICE));
    expect(answer.status).toBe(200);
    expect(answer.body.grant).toEqual(ENDED);
    expect(answer.body.command).toBeNull();
    expect(answer.ms).toBeLessThan(HOLD_MS);
    // An ended grant is not renewed by the answer.
    expect(w.store.touchGrant).not.toHaveBeenCalled();
  });

  it("delivers nothing that was waiting, then or on later polls", async () => {
    const answer = await duringHold(poll(w.service), async () => {
      await w.service.endSession(OWNER, DEVICE);
      w.issue();
    });
    expect(answer.body.command).toBeNull();
    const next = await poll(w.service);
    expect(next.body.command).toBeNull();
    expect(next.body.grant).toEqual(ENDED);
    expect(w.commands.map((c) => c.status)).toEqual(["issued"]);
  });

  it("withholds a command claimed just as control ended, and records it as not run", async () => {
    w.issue();
    w.hooks.afterClaim = () => w.service.endSession(OWNER, DEVICE);
    const answer = await poll(w.service);
    expect(answer.body.command).toBeNull();
    expect(answer.body.grant).toEqual(ENDED);
    expect(w.commands).toMatchObject([{ status: "NOT_EXECUTED", resultCode: "GRANT_INACTIVE" }]);
    expect(w.journal.markFailed).toHaveBeenCalledWith("execution-1", { code: "GRANT_INACTIVE" });
  });

  it("says ended when the grant runs out during the hold", async () => {
    w.grant.expiresAt = new Date(Date.now() + 200);
    const answer = await poll(w.service);
    expect(answer.body.grant).toEqual(ENDED);
    expect(answer.ms).toBeLessThan(HOLD_MS);
  });
});

describe("Phase 19.6 — revoked from the page", () => {
  const REVOKED = { version: DESKTOP_PROTOCOL_VERSION, error: { code: "DEVICE_REVOKED" } };

  it("answers the held poll at once with the signed refusal the agent wipes its key on", async () => {
    const answer = await duringHold(poll(w.service), () => w.service.revokeDevice(OWNER, DEVICE));
    expect(answer.status).toBe(403);
    expect(answer.body).toEqual(REVOKED);
    expect(answer.ms).toBeLessThan(HOLD_MS);
  });

  it("withholds a command claimed just as the device was revoked", async () => {
    w.issue();
    w.hooks.afterClaim = () => w.service.revokeDevice(OWNER, DEVICE);
    const answer = await poll(w.service);
    expect(answer.body).toEqual(REVOKED);
    expect(w.commands).toMatchObject([{ status: "NOT_EXECUTED", resultCode: "GRANT_INACTIVE" }]);
  });

  it("refuses an idle device revoked while its poll was being answered", async () => {
    w.grant.status = "ended";
    w.store.pollGrant.mockImplementationOnce(async () => {
      w.device.status = "revoked";
      return { grant: null, ended: null, expired: [] };
    });
    expect((await poll(w.service, null)).body).toEqual(REVOKED);
  });

  it("refuses every later poll the same way, and delivers nothing", async () => {
    await w.service.revokeDevice(OWNER, DEVICE);
    w.issue();
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const answer = await poll(w.service);
      expect(answer.status).toBe(403);
      expect(answer.body).toEqual(REVOKED);
    }
    expect(w.store.claimNextCommand).not.toHaveBeenCalled();
  });

  it("still refuses a replayed request before saying anything about the device", async () => {
    await w.service.revokeDevice(OWNER, DEVICE);
    const nonce = randomBytes(18).toString("base64url");
    await poll(w.service, GRANT, nonce);
    expect((await poll(w.service, GRANT, nonce)).body.error.code).toBe("REPLAY_DETECTED");
  });
});
