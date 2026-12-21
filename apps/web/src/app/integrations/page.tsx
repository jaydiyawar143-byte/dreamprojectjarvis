"use client";

// ---------------------------------------------------------------------------
// Integration Control Center.
//
// Replaces the passive status page. An operator can now see every integration's
// real health, verify it against the provider, open its detail, and reach the
// action that changes it.
//
// THREE THINGS IT DELIBERATELY DOES NOT DO.
//
// 1. IT HOLDS NO BUSINESS LOGIC. Every control posts to an endpoint that the
//    identically-named JARVIS tool also reaches, through ONE backend service.
//    A check written in this file would be a check the voice path does not
//    perform, and the two ways of operating an integration would quietly stop
//    being equivalent.
//
// 2. IT DOES NOT EXECUTE UNGATED. There is no button that sends a WhatsApp
//    message, triggers a workflow or changes a Meta budget without
//    confirmation. Those are tools, and tools run USER → ToolExecutor →
//    permission → approval → audit. A dashboard shortcut around that is the one
//    thing this page must never become.
//
// 3. IT DOES NOT GUESS. An integration whose credentials exist but has not been
//    verified reads "Not checked", never "Connected". Only a real connection
//    test can produce a green dot, and the timestamp of that test is shown
//    beside it.
//
// AUTO-VERIFY. When the page opens, every integration that is configured but
// not yet checked ("Not checked", and offering a test to this caller) is
// tested one after another through the same endpoint the Test button uses. A
// server verdict lasts ten minutes, so while the page is visible the list is
// re-read on that interval and anything that fell back to "Not checked" is
// tested again. This is the Test button pressed for the operator, not a
// shortcut: each run is a real provider read, counted in the same budget.
// Nothing that is not configured is ever tested, and a failed automatic test
// shows on its card, not as a page notice.
// ---------------------------------------------------------------------------

import { useCallback, useEffect, useMemo, useState } from "react";
import { Search } from "lucide-react";

import {
  connectIntegration,
  getIntegration,
  listIntegrations,
  reconnectIntegration,
  setIntegrationEnabled,
  testIntegration,
  type Integration,
  type IntegrationCategory,
} from "@/lib/api";
import { PageContainer, PageHeader } from "@/components/dashboard/page-container";
import { EmptyState, ErrorState, LoadingState } from "@/components/dashboard/states";
import { IntegrationCard } from "@/components/integrations/integration-card";
import { IntegrationDrawer } from "@/components/integrations/integration-drawer";

type Filter = "all" | "connected" | "not-connected" | "attention";

const FILTERS: Array<{ id: Filter; label: string }> = [
  { id: "all", label: "All" },
  { id: "connected", label: "Connected" },
  { id: "not-connected", label: "Not connected" },
  { id: "attention", label: "Needs attention" },
];

/** How often the list is re-read and stale verdicts re-tested: the server's verdict lifetime. */
const AUTO_VERIFY_INTERVAL_MS = 10 * 60 * 1000;

/** Configured, not yet checked, and this caller may test it. */
function needsAutoVerify(integration: Integration): boolean {
  return integration.health === "UNVERIFIED" && integration.supportedCommands.includes("testConnection");
}

const CATEGORY_LABEL: Record<IntegrationCategory, string> = {
  google: "Google",
  maps: "Maps",
  communication: "Communication",
  automation: "Automation",
  advertising: "Advertising",
  ai: "AI models",
  data: "Market data",
};

/** Which bucket a health value falls into for the filter row. */
function matchesFilter(integration: Integration, filter: Filter): boolean {
  switch (filter) {
    case "connected":
      return integration.health === "CONNECTED";
    case "not-connected":
      return integration.health === "NOT_CONNECTED" || integration.health === "DISABLED";
    case "attention":
      // Anything an operator would want to act on: a failed check, a partial
      // configuration, a degraded provider, or a grant that has expired. "Not
      // checked" is not attention — it is simply unverified.
      return (
        integration.health === "ERROR" ||
        integration.health === "DEGRADED" ||
        integration.health === "CONFIG_REQUIRED" ||
        integration.health === "NEEDS_REAUTH"
      );
    default:
      return true;
  }
}

export default function IntegrationsPage() {
  const [integrations, setIntegrations] = useState<Integration[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<Filter>("all");
  const [openId, setOpenId] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(async (options?: { quiet?: boolean }): Promise<Integration[] | null> => {
    if (!options?.quiet) setLoading(true);
    const res = await listIntegrations();
    if (!options?.quiet) setLoading(false);

    if (res.success && res.data) {
      setIntegrations(res.data.integrations);
      setError(null);
      return res.data.integrations;
    }
    // A failed background refresh keeps what is on screen.
    if (options?.quiet) return null;
    setIntegrations(null);
    setError(res.error?.message ?? "Integration status could not be read.");
    return null;
  }, []);

  /** Replaces one card in place, so a test does not reload the whole list. */
  const patch = useCallback((id: string, next: Partial<Integration>) => {
    setIntegrations((current) =>
      current ? current.map((i) => (i.id === id ? { ...i, ...next } : i)) : current
    );
  }, []);

  /** Re-reads ONE card from the server, so a change is never guessed at. */
  const reload = useCallback(
    async (id: string) => {
      const res = await getIntegration(id);
      if (res.success && res.data) {
        patch(id, res.data);
        return;
      }
      void load();
    },
    [patch, load]
  );

  const runTest = useCallback(
    async (id: string) => {
      setBusyId(id);
      setNotice(null);
      const res = await testIntegration(id);
      setBusyId(null);

      if (res.success && res.data) {
        patch(id, {
          health: res.data.health,
          detail: res.data.detail,
          lastTestedAt: res.data.checkedAt,
          lastError:
            res.data.health === "ERROR" || res.data.health === "DEGRADED" ? res.data.detail : null,
        });
        return;
      }
      // A failed test is a RESULT, not a page error: the reason the server gave
      // is the most useful thing on screen, so it is shown rather than hidden
      // behind a generic message.
      setNotice(res.error?.message ?? "The connection test could not be completed.");
      await reload(id);
    },
    [patch, reload]
  );

  /**
   * Tests every integration that is configured but not yet checked, one at a
   * time. Silent: a result lands on its card. Stops at the first refusal of
   * the test budget, so the operator's own Test button is never starved.
   */
  const autoVerify = useCallback(
    async (list: Integration[], cancelled: () => boolean) => {
      for (const integration of list.filter(needsAutoVerify)) {
        if (cancelled()) return;
        setBusyId(integration.id);
        const res = await testIntegration(integration.id);
        setBusyId((current) => (current === integration.id ? null : current));
        if (cancelled()) return;
        if (res.success && res.data) {
          patch(integration.id, {
            health: res.data.health,
            detail: res.data.detail,
            lastTestedAt: res.data.checkedAt,
            lastError:
              res.data.health === "ERROR" || res.data.health === "DEGRADED" ? res.data.detail : null,
          });
          continue;
        }
        if (res.error?.code === "RATE_LIMITED") return;
        await reload(integration.id);
      }
    },
    [patch, reload]
  );

  useEffect(() => {
    let stopped = false;
    const cancelled = () => stopped;

    const cycle = async (quiet: boolean) => {
      const list = await load({ quiet });
      if (list && !cancelled()) await autoVerify(list, cancelled);
    };

    void cycle(false);
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") void cycle(true);
    }, AUTO_VERIFY_INTERVAL_MS);

    return () => {
      stopped = true;
      window.clearInterval(timer);
    };
  }, [load, autoVerify]);

  /**
   * Begins consent.
   *
   * The authorization URL is built and signed by the SERVER — the browser only
   * follows it. Nothing about the scope set is decided here, which is what
   * stops the page from asking for more access than the server intends.
   */
  const runConnect = useCallback(
    async (integration: Integration) => {
      setBusyId(integration.id);
      setNotice(null);

      const res = await connectIntegration(integration.id);
      setBusyId(null);

      if (res.success && res.data?.authUrl) {
        window.location.href = res.data.authUrl;
        return;
      }
      setNotice(res.error?.message ?? "Could not start the authorization flow.");
    },
    []
  );

  /**
   * Requests the incremental WRITE upgrade for the named services.
   *
   * Same server-built consent URL as `runConnect` — the only difference is
   * `accessLevel: "write"`, which the SERVER turns into read+write scopes for
   * those services via `scopesForWriteUpgrade`. Nothing here names a scope.
   *
   * The existing grant survives: the URL carries `include_granted_scopes=true`,
   * and the callback unions the newly granted scopes onto the stored ones, so
   * upgrading Gmail cannot cost the user their Ads access.
   */
  const runGrantWrite = useCallback(
    async (integration: Integration, services: string[]) => {
      setBusyId(integration.id);
      setNotice(null);

      const res = await connectIntegration(integration.id, services, "write");
      setBusyId(null);

      if (res.success && res.data?.authUrl) {
        window.location.href = res.data.authUrl;
        return;
      }
      setNotice(res.error?.message ?? "Could not start the permission upgrade.");
    },
    []
  );

  /**
   * Refreshes authorization without discarding the connection.
   *
   * When the provider refuses the refresh the server answers with a re-consent
   * link inside the message, which is shown verbatim — it is the actionable
   * part, and paraphrasing it would lose the link.
   */
  const runReconnect = useCallback(
    async (integration: Integration) => {
      setBusyId(integration.id);
      setNotice(null);

      const res = await reconnectIntegration(integration.id);
      setBusyId(null);

      setNotice(res.success ? (res.data?.message ?? "Reconnected.") : (res.error?.message ?? "Could not reconnect."));
      await reload(integration.id);
    },
    [reload]
  );

  const runToggleEnabled = useCallback(
    async (integration: Integration, enabled: boolean) => {
      setBusyId(integration.id);
      setNotice(null);

      const res = await setIntegrationEnabled(integration.id, enabled);
      setBusyId(null);

      if (res.success && res.data) {
        setNotice(res.data.message);
        if (res.data.view) patch(integration.id, res.data.view);
        else await reload(integration.id);
        return;
      }
      setNotice(res.error?.message ?? "Could not change the integration state.");
    },
    [patch, reload]
  );

  const visible = useMemo(() => {
    if (!integrations) return [];
    const needle = query.trim().toLowerCase();
    return integrations.filter((i) => {
      if (!matchesFilter(i, filter)) return false;
      if (!needle) return true;
      return (
        i.name.toLowerCase().includes(needle) ||
        i.subtitle.toLowerCase().includes(needle) ||
        CATEGORY_LABEL[i.category].toLowerCase().includes(needle) ||
        i.actions.some((a) => a.label.toLowerCase().includes(needle))
      );
    });
  }, [integrations, query, filter]);

  const grouped = useMemo(() => {
    const map = new Map<IntegrationCategory, Integration[]>();
    for (const integration of visible) {
      const list = map.get(integration.category) ?? [];
      list.push(integration);
      map.set(integration.category, list);
    }
    return [...map.entries()];
  }, [visible]);

  const open = integrations?.find((i) => i.id === openId) ?? null;

  const counts = useMemo(() => {
    const all = integrations ?? [];
    return {
      total: all.length,
      connected: all.filter((i) => i.health === "CONNECTED").length,
      attention: all.filter((i) => matchesFilter(i, "attention")).length,
    };
  }, [integrations]);

  return (
    <PageContainer>
      <PageHeader
        title="Integration Control Center"
        description="Connect, verify and monitor everything JARVIS talks to. Credentials are stored encrypted on the server and never returned to the browser."
      />

      {loading && <LoadingState label="Reading integration status" />}

      {!loading && error && (
        <ErrorState title="Integrations unavailable" message={error} onRetry={() => void load()} />
      )}

      {!loading && !error && integrations && (
        <div className="space-y-5">
          {/* Controls */}
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative min-w-[12rem] flex-1">
              <label htmlFor="integration-search" className="sr-only">
                Search integrations
              </label>
              <Search
                size={12}
                aria-hidden
                className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-sys-dim"
              />
              <input
                id="integration-search"
                data-testid="integration-search"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Search integrations…"
                className="sys-focus w-full rounded-md border border-sys-control bg-black/40 py-1.5 pl-7 pr-2 text-sm text-white placeholder:text-sys-dim"
              />
            </div>

            <div className="flex flex-wrap gap-1" role="group" aria-label="Filter integrations">
              {FILTERS.map((f) => (
                <button
                  key={f.id}
                  type="button"
                  data-testid={`integration-filter-${f.id}`}
                  onClick={() => setFilter(f.id)}
                  aria-pressed={filter === f.id}
                  className={`sys-focus rounded border px-2 py-1 font-mono text-xs uppercase tracking-hud transition-colors ${
                    filter === f.id
                      ? "border-sys-cyan/40 bg-sys-cyan/10 text-sys-cyan"
                      : "border-sys-line text-sys-dim hover:text-white"
                  }`}
                >
                  {f.label}
                </button>
              ))}
            </div>
          </div>

          <p data-testid="integration-summary" className="text-xs text-sys-dim">
            {counts.connected} of {counts.total} verified connected
            {counts.attention > 0 && ` · ${counts.attention} need attention`}
          </p>

          {notice && (
            <p data-testid="integration-notice" className="text-xs leading-relaxed text-amber-300/90">
              {notice}
            </p>
          )}

          {visible.length === 0 && (
            <EmptyState
              title="No integrations match"
              message="Try a different search or filter."
            />
          )}

          {grouped.map(([category, items]) => (
            <section key={category} className="space-y-3">
              <h2 className="font-mono text-xs uppercase tracking-hud text-sys-dim">
                {CATEGORY_LABEL[category]}
              </h2>
              <div className="grid gap-3 lg:grid-cols-2">
                {items.map((integration) => (
                  <IntegrationCard
                    key={integration.id}
                    integration={integration}
                    busy={busyId === integration.id}
                    onTest={() => void runTest(integration.id)}
                    onManage={() => setOpenId(integration.id)}
                    onConnect={() => void runConnect(integration)}
                    onReconnect={() => void runReconnect(integration)}
                    onGrantWrite={(services) => void runGrantWrite(integration, services)}
                    onToggleEnabled={(enabled) => void runToggleEnabled(integration, enabled)}
                  />
                ))}
              </div>
            </section>
          ))}
        </div>
      )}

      {open && (
        <IntegrationDrawer
          integration={open}
          busy={busyId === open.id}
          onClose={() => setOpenId(null)}
          onTest={() => void runTest(open.id)}
          onReconnect={() => void runReconnect(open)}
          onChanged={(message) => {
            setNotice(message);
            void reload(open.id);
          }}
        />
      )}
    </PageContainer>
  );
}
