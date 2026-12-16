// ---------------------------------------------------------------------------
// Integration Reliability Stage 2 — what the person sees.
//
//   Integration Center   A switch that cannot be read is STATUS UNAVAILABLE with a
//                        Repair action — never "enabled", never a blank. Repair
//                        sends `enable`, which rewrites the switch.
//   Meta Ads page        A switched-off Meta is "switched off", not "not
//                        authorized"; a state that could not be verified says that.
//                        Any other denial is still "not authorized".
//
// lib/api is mocked — no network.
// ---------------------------------------------------------------------------

import { beforeEach, describe, expect, it, vi } from "vitest";
import React from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

import { IntegrationCard } from "../src/components/integrations/integration-card";
import MetaAdsPage from "../src/app/meta-ads/page";
import * as api from "../src/lib/api";
import type { Integration } from "../src/lib/api";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn(), back: vi.fn() }),
  usePathname: () => "/meta-ads",
  useSearchParams: () => new URLSearchParams(),
}));

vi.mock("../src/lib/api", async () => {
  const actual = await vi.importActual<typeof import("../src/lib/api")>("../src/lib/api");
  return {
    ...actual,
    getMetaAccount: vi.fn(),
    getMetaOverview: vi.fn(),
    getMetaTimeseries: vi.fn(),
    getMetaCampaigns: vi.fn(),
    listOpportunities: vi.fn(),
  };
});
const mocked = vi.mocked(api);
const refused = (code: string, message: string) => ({ success: false as const, error: { code, message }, timestamp: "" });

function integration(over: Record<string, unknown> = {}): Integration {
  return {
    id: "meta",
    name: "Meta Ads",
    subtitle: "Facebook and Instagram ads",
    category: "advertising",
    configKind: "form",
    connection: "CONNECTED",
    health: "UNVERIFIED",
    detail: "Set up. Not checked yet.",
    account: null,
    config: [],
    configComplete: true,
    missingConfig: [],
    permissions: [],
    actions: [],
    enabledServices: [],
    usage: null,
    lastTestedAt: null,
    lastSuccessfulSyncAt: null,
    lastError: null,
    effectiveSource: "server environment",
    supportedCommands: ["status", "testConnection", "enable", "disable", "configure"],
    ...over,
  } as unknown as Integration;
}

const UNREADABLE_DETAIL = "Status unavailable: JARVIS cannot read whether this integration is switched on, so it is not being used. Choose Repair to switch it on again — the connection and its credentials are kept.";

function card(i: Integration, onToggleEnabled = vi.fn()) {
  render(
    <IntegrationCard
      integration={i}
      busy={false}
      onTest={vi.fn()}
      onManage={vi.fn()}
      onConnect={vi.fn()}
      onReconnect={vi.fn()}
      onToggleEnabled={onToggleEnabled}
    />
  );
  return onToggleEnabled;
}

describe("the Integration Center card", () => {
  it("says STATUS UNAVAILABLE for an unreadable switch, explains it, and offers Repair — not Disable", () => {
    const toggle = card(integration({ stateUnreadable: true, health: "ERROR", detail: UNREADABLE_DETAIL }));

    expect(screen.getByTestId("integration-card-meta").getAttribute("data-health")).toBe("STATUS_UNAVAILABLE");
    expect(screen.getByText("Status unavailable")).toBeTruthy();
    expect(screen.getByText(UNREADABLE_DETAIL)).toBeTruthy();
    expect(screen.queryByText("Enabled")).toBeNull();

    const button = screen.getByTestId("integration-toggle-meta");
    expect(button.textContent).toBe("Repair");
    fireEvent.click(button);
    // Repair asks the server to ENABLE — the explicit toggle that rewrites the switch.
    expect(toggle).toHaveBeenCalledWith(true);
  });

  it("keeps Disable for an enabled integration and Enable for a disabled one", () => {
    const enabledToggle = card(integration());
    expect(screen.getByTestId("integration-toggle-meta").textContent).toBe("Disable");
    fireEvent.click(screen.getByTestId("integration-toggle-meta"));
    expect(enabledToggle).toHaveBeenCalledWith(false);
  });

  it("shows Enable (and the existing wording) for a switched-off integration", () => {
    const toggle = card(integration({ connection: "DISABLED", health: "DISABLED", detail: "Switched off." }));
    expect(screen.getByText("Disabled")).toBeTruthy();
    expect(screen.queryByText("Status unavailable")).toBeNull();
    expect(screen.getByTestId("integration-toggle-meta").textContent).toBe("Enable");
    fireEvent.click(screen.getByTestId("integration-toggle-meta"));
    expect(toggle).toHaveBeenCalledWith(true);
  });

  it("does not offer Repair when the server did not flag the switch", () => {
    card(integration({ health: "ERROR", detail: "The last check failed." }));
    expect(screen.queryByText("Repair")).toBeNull();
    expect(screen.queryByText("Status unavailable")).toBeNull();
  });
});

describe("the Meta Ads page", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocked.getMetaOverview.mockResolvedValue(refused("INTEGRATION_DISABLED", "x") as never);
    mocked.getMetaTimeseries.mockResolvedValue(refused("INTEGRATION_DISABLED", "x") as never);
    mocked.getMetaCampaigns.mockResolvedValue(refused("INTEGRATION_DISABLED", "x") as never);
    mocked.listOpportunities.mockResolvedValue({ success: true, data: { items: [], total: 0 }, timestamp: "" } as never);
  });

  it("says Meta Ads is switched off — and not 'not authorized'", async () => {
    mocked.getMetaAccount.mockResolvedValue(refused("INTEGRATION_DISABLED", "The Meta Ads integration is switched off.") as never);
    render(<MetaAdsPage />);
    await waitFor(() => expect(screen.getByText("Meta Ads is switched off")).toBeTruthy());
    expect(screen.queryByText("Not authorized for this account")).toBeNull();
    expect(screen.getByText(/Switch it back on there/)).toBeTruthy();
  });

  it("says the status could not be verified when it could not be", async () => {
    mocked.getMetaAccount.mockResolvedValue(refused("INTEGRATION_STATE_UNAVAILABLE", "could not be verified") as never);
    render(<MetaAdsPage />);
    await waitFor(() => expect(screen.getByText("Meta Ads status unavailable")).toBeTruthy());
    expect(screen.queryByText("Not authorized for this account")).toBeNull();
  });

  it("still says 'not authorized' for an ordinary denial", async () => {
    mocked.getMetaAccount.mockResolvedValue(refused("FORBIDDEN", "Not authorized to access this ad account") as never);
    render(<MetaAdsPage />);
    await waitFor(() => expect(screen.getByText("Not authorized for this account")).toBeTruthy());
    expect(screen.queryByText("Meta Ads is switched off")).toBeNull();
  });
});
