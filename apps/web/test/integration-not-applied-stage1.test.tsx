// ---------------------------------------------------------------------------
// Integration Reliability, Stage 1 — a stored value nothing reads is not shown
// as active configuration.
//
// The server marks the three Google Ads fields `notApplied`. The drawer must
// say so next to the field, and must not say it for a field that is used.
// ---------------------------------------------------------------------------

import { describe, it, expect, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { IntegrationDrawer } from "../src/components/integrations/integration-drawer";
import type { Integration } from "../src/lib/api";

const field = (over: Record<string, unknown>) => ({
  name: "x",
  label: "X",
  kind: "text",
  required: false,
  hasValue: false,
  masked: null,
  value: null,
  serverManaged: false,
  ...over,
});

const google = {
  id: "google",
  name: "Google",
  subtitle: "",
  category: "google",
  configKind: "oauth",
  connection: "NOT_CONNECTED",
  health: "NOT_CONNECTED",
  detail: "Connect through Google.",
  account: null,
  config: [
    field({ name: "adsDeveloperToken", label: "Google Ads developer token", kind: "secret", notApplied: true }),
    field({ name: "adsCustomerId", label: "Google Ads customer ID", notApplied: true }),
    field({ name: "usedField", label: "A field that is used" }),
  ],
  configComplete: true,
  missingConfig: [],
  permissions: [],
  actions: [],
  enabledServices: [],
  usage: null,
  lastTestedAt: null,
  lastSuccessfulSyncAt: null,
  lastError: null,
  effectiveSource: "oauth",
  supportedCommands: ["status", "configure", "validateConfig", "testConnection"],
} as unknown as Integration;

describe("the drawer's configuration form", () => {
  it("marks a field the server says is not applied, and only that field", () => {
    render(
      <IntegrationDrawer
        integration={google}
        busy={false}
        onClose={vi.fn()}
        onTest={vi.fn()}
        onReconnect={vi.fn()}
        onChanged={vi.fn()}
      />
    );

    expect(screen.getByTestId("config-not-applied-adsDeveloperToken").textContent).toContain("Not used by JARVIS");
    expect(screen.getByTestId("config-not-applied-adsCustomerId").textContent).toContain("saved for reference only");
    expect(screen.queryByTestId("config-not-applied-usedField")).toBeNull();
  });
});
