import { afterEach, describe, expect, it, vi } from "vitest";
import { listUnreadGmail } from "../src/lib/api";

afterEach(() => vi.unstubAllGlobals());

describe("Workspace task envelope on a non-2xx", () => {
  it.each([
    [403, "permission_missing"],
    [409, "not_connected"],
    [409, "needs_reauth"],
  ])("keeps the %i %s state", async (code, status) => {
    const body = { success: false, source: "gmail", status, data: null, message: "Grant access." };
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(body), { status: code })));

    await expect(listUnreadGmail()).resolves.toEqual(body);
  });

  it("keeps the status and payload of a successful read", async () => {
    const body = { success: true, source: "gmail", status: "ok", data: { messages: [] } };
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(body), { status: 200 })));

    await expect(listUnreadGmail()).resolves.toEqual(body);
  });
});
