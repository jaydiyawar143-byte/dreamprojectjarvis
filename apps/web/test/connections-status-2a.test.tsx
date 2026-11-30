// ---------------------------------------------------------------------------
// Phase 2A — Settings → Connections and the Integration Center say the same
// thing, in the same words, and neither claims more than was checked.
//
// The server decides the state (one classification over the IntegrationView);
// these assert what the two screens SHOW of it: the new states have their own
// badge and words, "verified" is never printed for a stored-state check, and a
// provider-backed check is labelled as one on both screens.
// ---------------------------------------------------------------------------

import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen } from "@testing-library/react";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => "/settings/connections",
  useSearchParams: () => new URLSearchParams(),
}));

vi.mock("../src/lib/api", async () => {
  const actual = await vi.importActual<typeof import("../src/lib/api")>("../src/lib/api");
  return { ...actual, listCredentials: vi.fn(), saveCredentials: vi.fn(), testCredentials: vi.fn(), removeCredentials: vi.fn() };
});

import * as api from "../src/lib/api";
import ConnectionsPage from "../src/app/settings/connections/page";
import { IntegrationCard } from "../src/components/integrations/integration-card";

const mocked = vi.mocked(api);
const ts = () => new Date().toISOString();

const google = (over: Partial<api.CredentialProvider> = {}): api.CredentialProvider => ({
  id: "google",
  label: "Google Ads",
  kind: "oauth",
  description: "Connected by consent.",
  testable: false,
  fields: [],
  status: "CONFIGURED",
  detail: "Google is connected.",
  effectiveSource: "oauth",
  connectUrl: "/api/v1/google/connect",
  ...over,
});

const listWith = (...providers: api.CredentialProvider[]) =>
  mocked.listCredentials.mockResolvedValue({ success: true, data: { providers }, timestamp: ts() } as never);

beforeEach(() => {
  vi.clearAllMocks();
  sessionStorage.clear();
  localStorage.clear();
});

describe("Settings → Connections", () => {
  it.each([
    ["PERMISSION_MISSING", "Permission missing"],
    ["NEEDS_REAUTH", "Reauthorization required"],
    ["VERIFICATION_UNAVAILABLE", "Verification unavailable"],
  ] as const)("shows %s as its own state, in plain words", async (status, label) => {
    listWith(google({ status }));
    render(<ConnectionsPage />);
    const badge = await screen.findByTestId(`credential-status-${status}`);
    expect(badge).toHaveTextContent(label);
  });

  it("shows the server's own words for the state when it sends them", async () => {
    listWith(google({ status: "CONFIGURED", statusKind: "connected_not_verified", statusLabel: "Connected — not recently verified" }));
    render(<ConnectionsPage />);
    expect(await screen.findByTestId("credential-status-CONFIGURED")).toHaveTextContent("Connected — not recently verified");
  });

  it("says whether the last check reached the provider, and prints nothing when none was recent", async () => {
    listWith(google({ status: "CONNECTED", verifiedBy: "provider" }));
    const { unmount } = render(<ConnectionsPage />);
    expect(await screen.findByTestId("credential-verified-by-google")).toHaveTextContent("reached the provider");
    unmount();

    listWith(google({ status: "CONFIGURED", verifiedBy: "stored_state" }));
    const second = render(<ConnectionsPage />);
    expect(await screen.findByTestId("credential-verified-by-google")).toHaveTextContent("provider was not contacted");
    second.unmount();

    listWith(google({ status: "CONFIGURED", verifiedBy: null }));
    render(<ConnectionsPage />);
    await screen.findByTestId("credential-card-google");
    expect(screen.queryByTestId("credential-verified-by-google")).toBeNull();
  });

  it("keeps the original states exactly as they were", async () => {
    listWith(google({ status: "NOT_CONNECTED" }));
    render(<ConnectionsPage />);
    expect(await screen.findByTestId("credential-status-NOT_CONNECTED")).toHaveTextContent("Not connected");
  });
});

describe("Integration Center card", () => {
  const integration = (over: Partial<api.Integration> = {}): api.Integration =>
    ({
      id: "google", name: "Google", subtitle: "", category: "google", configKind: "oauth",
      connection: "CONNECTED", health: "CONNECTED", detail: "Connected.", account: null,
      config: [], configComplete: true, missingConfig: [], permissions: [], actions: [],
      enabledServices: [], usage: null, lastTestedAt: ts(), lastSuccessfulSyncAt: null, lastError: null,
      effectiveSource: "oauth", supportedCommands: ["testConnection"], ...over,
    }) as api.Integration;

  const card = (i: api.Integration) =>
    render(<IntegrationCard integration={i} busy={false} onTest={vi.fn()} onManage={vi.fn()} onConnect={vi.fn()} onReconnect={vi.fn()} onToggleEnabled={vi.fn()} />);

  it("labels a provider-backed check as one", () => {
    card(integration({ verification: { basis: "provider", outcome: "verified", checkedAt: ts() } }));
    expect(screen.getByTestId("integration-verification-google")).toHaveTextContent("Checked with the provider");
  });

  it("labels a stored-state check as that, never as a provider check", () => {
    card(integration({ verification: { basis: "stored_state", outcome: "verified", checkedAt: ts() } }));
    const line = screen.getByTestId("integration-verification-google");
    expect(line).toHaveTextContent("Checked stored connection only");
    expect(line).not.toHaveTextContent(/provider/i);
  });

  it("prints no verification line when nothing was checked recently", () => {
    card(integration({ health: "UNVERIFIED", verification: null }));
    expect(screen.queryByTestId("integration-verification-google")).toBeNull();
    // And the card still says what it always said: set up, not checked.
    expect(screen.getByTestId("integration-connection-google")).toHaveTextContent("Set up");
  });
});
