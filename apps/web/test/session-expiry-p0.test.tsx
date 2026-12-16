// ---------------------------------------------------------------------------
// P0 — the session-expiry notice, from the API's signal to the words on screen.
// ---------------------------------------------------------------------------

import { describe, it, expect, vi, beforeEach } from "vitest";
import React from "react";
import { render, screen, act, waitFor } from "@testing-library/react";

type Listener = () => void;
const listenerRef: { current: Listener | null } = { current: null };

vi.mock("@/lib/api", () => ({
  bootstrapSession: vi.fn(async () => true),
  getMe: vi.fn(async () => ({
    success: true,
    data: { id: "u1", email: "a@b.c", name: "A", role: "member" },
  })),
  login: vi.fn(),
  register: vi.fn(),
  logout: vi.fn(async () => undefined),
  clearTokens: vi.fn(),
  setRemember: vi.fn(),
  setSessionExpiredListener: (listener: Listener | null) => {
    listenerRef.current = listener;
  },
}));

import { AuthProvider, useAuth } from "@/lib/auth";
import { AuthConsole } from "../src/components/auth/auth-console";

function Probe() {
  const { authenticated, sessionExpired, loading, clearSessionExpired } = useAuth();
  return (
    <div>
      <span data-testid="state">
        {loading ? "loading" : authenticated ? "in" : "out"}|{sessionExpired ? "expired" : "ok"}
      </span>
      <button onClick={clearSessionExpired}>dismiss</button>
    </div>
  );
}

beforeEach(() => {
  listenerRef.current = null;
});

describe("P0 — the provider's half", () => {
  it("drops the session and flags the expiry when the API reports a refused refresh", async () => {
    render(
      <AuthProvider>
        <Probe />
      </AuthProvider>
    );
    await waitFor(() => expect(screen.getByTestId("state").textContent).toBe("in|ok"));

    expect(listenerRef.current).not.toBeNull();
    act(() => listenerRef.current?.());

    expect(screen.getByTestId("state").textContent).toBe("out|expired");
  });

  it("clears the flag once the person has seen it", async () => {
    render(
      <AuthProvider>
        <Probe />
      </AuthProvider>
    );
    await waitFor(() => expect(screen.getByTestId("state").textContent).toBe("in|ok"));
    act(() => listenerRef.current?.());

    act(() => screen.getByText("dismiss").click());

    expect(screen.getByTestId("state").textContent).toBe("out|ok");
  });

  it("unregisters its listener when it unmounts", async () => {
    const view = render(
      <AuthProvider>
        <Probe />
      </AuthProvider>
    );
    await waitFor(() => expect(listenerRef.current).not.toBeNull());
    view.unmount();
    expect(listenerRef.current).toBeNull();
  });
});

describe("P0 — the login screen's half", () => {
  const baseProps = {
    mode: "login" as const,
    direction: 1,
    phase: "idle" as const,
    stages: { identity: "idle", credential: "idle", security: "idle", system: "idle" } as never,
    onLogin: vi.fn(),
    onSignup: vi.fn(),
    onSwitch: vi.fn(),
    onDismissError: vi.fn(),
    googleEnabled: false,
  };

  it("shows the notice, above the form, when one is given", () => {
    render(<AuthConsole {...(baseProps as never)} notice="Your session expired. Sign in again." />);
    const notice = screen.getByTestId("auth-notice");
    expect(notice.textContent).toContain("Your session expired");
    expect(notice.getAttribute("role")).toBe("status");
  });

  it("shows nothing when there is no notice", () => {
    render(<AuthConsole {...(baseProps as never)} />);
    expect(screen.queryByTestId("auth-notice")).toBeNull();
  });
});
