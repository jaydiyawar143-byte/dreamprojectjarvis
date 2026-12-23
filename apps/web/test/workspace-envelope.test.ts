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
});
