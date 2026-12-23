// ---------------------------------------------------------------------------
// Google Analytics 4 — read-only.
//
// Two reads: which properties the account can see, and one of three fixed
// reports on a property.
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

function invalid<T>(message: string): GoogleCallOutcome<T> {
  return { ok: false, status: "provider_error", message };
}
