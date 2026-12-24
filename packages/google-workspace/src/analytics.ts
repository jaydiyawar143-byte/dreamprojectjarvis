// ---------------------------------------------------------------------------
// Google Analytics 4 — read-only.
//
// Three reads: which properties the account can see, one of three fixed
// reports on a property, and traffic totals per client.
//
// The Data API takes a report as a POST body although it changes nothing, and
// `callGoogle` is GET-only on purpose. The one POST lives here, is not
// exported, and its URL is built from a constant host and a digits-only
// property id, so it cannot reach any other method.
// ---------------------------------------------------------------------------

import { buildUrl, callGoogle, classifyFailure, DEFAULT_TIMEOUT_MS, type GoogleCallOutcome } from "./http.js";

const ADMIN_BASE = "https://analyticsadmin.googleapis.com/v1beta";
const DATA_BASE = "https://analyticsdata.googleapis.com/v1beta";
const MAX_ROWS = 50;
/** Properties totalled in one summary, and how many are asked for at once. */
const MAX_CLIENTS = 25;
const CONCURRENCY = 5;
const TOTALS = ["sessions", "activeUsers", "screenPageViews"] as const;

const REPORTS = {
  pages: { dimension: "pagePath", metrics: ["screenPageViews", "activeUsers"] },
  events: { dimension: "eventName", metrics: ["eventCount", "totalUsers"] },
  sources: { dimension: "sessionSourceMedium", metrics: ["sessions", "activeUsers"] },
} as const;

export type AnalyticsReportKind = keyof typeof REPORTS;

export interface AnalyticsProperty {
  propertyId: string;
  name: string;
  accountName: string;
}

export interface AnalyticsReport {
  propertyId: string;
  report: AnalyticsReportKind;
  days: number;
  /** One per dimension value, largest first. Keys are GA4's own names. */
  rows: Array<Record<string, string>>;
}

export interface TrafficTotals {
  sessions: number;
  users: number;
  pageViews: number;
}

export interface ClientTraffic extends AnalyticsProperty {
  current: TrafficTotals;
  /** The same number of days immediately before. */
  previous: TrafficTotals;
}

export interface TrafficSummary {
  days: number;
  /** What `previous` covers, and what to be careful about when comparing. */
  comparedWith: string;
  clients: ClientTraffic[];
  /** Matched properties whose report failed. Never silently dropped. */
  failed: Array<{ name: string; reason: string }>;
  /** Matched properties left out because of the per-call limit. */
  omitted: number;
  /** Set only when a client name matched nothing. */
  availableNames?: string[];
}

export interface AnalyticsServiceDeps {
  fetchImpl?: typeof fetch;
}

interface AccountSummaries {
  accountSummaries?: Array<{
    displayName?: string;
    propertySummaries?: Array<{ property?: string; displayName?: string }>;
  }>;
}

interface RunReportBody {
  rows?: Array<{ dimensionValues?: Array<{ value?: string }>; metricValues?: Array<{ value?: string }> }>;
}

export class GoogleAnalyticsService {
  constructor(private readonly deps: AnalyticsServiceDeps = {}) {}

  async listProperties(
    accessToken: string,
    signal?: AbortSignal
  ): Promise<GoogleCallOutcome<{ properties: AnalyticsProperty[] }>> {
    const outcome = await callGoogle<AccountSummaries>({
      accessToken,
      url: buildUrl(`${ADMIN_BASE}/accountSummaries`, { pageSize: 200 }),
      ...(signal ? { signal } : {}),
      ...(this.deps.fetchImpl ? { fetchImpl: this.deps.fetchImpl } : {}),
    });
    if (!outcome.ok) return outcome;

    const properties = (outcome.body.accountSummaries ?? []).flatMap((account) =>
      (account.propertySummaries ?? []).map((p) => ({
        propertyId: (p.property ?? "").replace("properties/", ""),
        name: p.displayName ?? "",
        accountName: account.displayName ?? "",
      }))
    );
    return { ok: true, body: { properties } };
  }

  async runReport(
    accessToken: string,
    input: { propertyId: string; report: string; days: number },
    signal?: AbortSignal
  ): Promise<GoogleCallOutcome<AnalyticsReport>> {
    const { propertyId, days } = input;
    if (!/^\d{1,20}$/.test(propertyId)) {
      return invalid("A GA4 property id is a number. List the properties first.");
    }
    if (!Object.hasOwn(REPORTS, input.report)) {
      return invalid("The report must be one of: pages, events, sources.");
    }
    const report = input.report as AnalyticsReportKind;
    const { dimension, metrics } = REPORTS[report];

    const outcome = await this.postReport(
      accessToken,
      `${DATA_BASE}/properties/${propertyId}:runReport`,
      {
        dateRanges: [{ startDate: days <= 1 ? "today" : `${days - 1}daysAgo`, endDate: "today" }],
        dimensions: [{ name: dimension }],
        metrics: metrics.map((name) => ({ name })),
        orderBys: [{ metric: { metricName: metrics[0] }, desc: true }],
        limit: MAX_ROWS,
      },
      signal
    );
    if (!outcome.ok) return outcome;

    const rows = (outcome.body.rows ?? []).map((row) => {
      const out: Record<string, string> = { [dimension]: row.dimensionValues?.[0]?.value ?? "" };
      metrics.forEach((name, i) => (out[name] = row.metricValues?.[i]?.value ?? "0"));
      return out;
    });
    return { ok: true, body: { propertyId, report, days, rows } };
  }

  /**
   * Traffic totals for one client by name, or for every property.
   *
   * A "client" is a GA4 property: the name is matched against property names
   * first, and against account names only if no property name matches — an
   * agency often keeps every client under one account carrying its own name.
   */
  async trafficSummary(
    accessToken: string,
    input: { client?: string; days: number },
    signal?: AbortSignal
  ): Promise<GoogleCallOutcome<TrafficSummary>> {
    const listed = await this.listProperties(accessToken, signal);
    if (!listed.ok) return listed;

    const { days } = input;
    const all = listed.body.properties;
    const wanted = normalise(input.client ?? "");
    let matched = all;
    if (wanted) {
      matched = all.filter((p) => normalise(p.name).includes(wanted));
      if (matched.length === 0) matched = all.filter((p) => normalise(p.accountName).includes(wanted));
    }

    const span = days <= 1 ? 1 : days;
    const summary: TrafficSummary = {
      days: span,
      comparedWith:
        span === 1
          ? "the whole of yesterday (today is still in progress, so a lower number is expected)"
          : `the ${span} days before these (the current period includes today, which is still in progress)`,
      clients: [],
      failed: [],
      omitted: Math.max(0, matched.length - MAX_CLIENTS),
    };
    if (wanted && matched.length === 0) {
      summary.availableNames = all.map((p) => p.name);
      return { ok: true, body: summary };
    }

    const dateRanges =
      span === 1
        ? [
            { startDate: "today", endDate: "today" },
            { startDate: "yesterday", endDate: "yesterday" },
          ]
        : [
            { startDate: `${span - 1}daysAgo`, endDate: "today" },
            { startDate: `${span * 2 - 1}daysAgo`, endDate: `${span}daysAgo` },
          ];

    const targets = matched.slice(0, MAX_CLIENTS);
    let firstFailure: GoogleCallOutcome<TrafficSummary> | undefined;
    for (let i = 0; i < targets.length; i += CONCURRENCY) {
      const batch = targets.slice(i, i + CONCURRENCY);
      const outcomes = await Promise.all(
        batch.map((p) =>
          this.postReport(
            accessToken,
            `${DATA_BASE}/properties/${encodeURIComponent(p.propertyId)}:runReport`,
            { dateRanges, metrics: TOTALS.map((name) => ({ name })) },
            signal
          )
        )
      );
      outcomes.forEach((outcome, n) => {
        const property = batch[n]!;
        if (!outcome.ok) {
          firstFailure ??= outcome;
          summary.failed.push({ name: property.name, reason: outcome.message });
          return;
        }
        summary.clients.push({
          ...property,
          current: totalsFor(outcome.body, "date_range_0"),
          previous: totalsFor(outcome.body, "date_range_1"),
        });
      });
    }

    // Nothing could be read at all: report the failure itself, so an expired or
    // unpermitted connection is not presented as an empty result.
    if (firstFailure && summary.clients.length === 0) return firstFailure;

    summary.clients.sort((x, y) => y.current.sessions - x.current.sessions);
    return { ok: true, body: summary };
  }

  private async postReport(
    accessToken: string,
    url: string,
    body: unknown,
    signal?: AbortSignal
  ): Promise<GoogleCallOutcome<RunReportBody>> {
    const fetchImpl = this.deps.fetchImpl ?? globalThis.fetch;
    const timeout = AbortSignal.timeout(DEFAULT_TIMEOUT_MS);
    try {
      const response = await fetchImpl(url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          Accept: "application/json",
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
      const json: unknown = await response.json().catch(() => ({}));
      return response.ok
        ? { ok: true, body: json as RunReportBody }
        : classifyFailure(response.status, json);
    } catch {
      return { ok: false, status: "provider_error", message: "Google Analytics could not be reached." };
    }
  }
}

/** Lowercase letters and digits only, so "Digital One Box" finds "digitalonebox.com". */
function normalise(text: string): string {
  return text.toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, "");
}

/** GA4 omits the row for a date range with no data, which means zero. */
function totalsFor(body: RunReportBody, range: string): TrafficTotals {
  const row = body.rows?.find((r) => r.dimensionValues?.[0]?.value === range);
  const value = (i: number) => Number(row?.metricValues?.[i]?.value ?? 0);
  return { sessions: value(0), users: value(1), pageViews: value(2) };
}

function invalid<T>(message: string): GoogleCallOutcome<T> {
  return { ok: false, status: "provider_error", message };
}
