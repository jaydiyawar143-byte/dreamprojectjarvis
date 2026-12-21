// ---------------------------------------------------------------------------
// Indian IPOs (mainboard and SME) for `trading.analyze` action `ipo_list`.
//
// SOURCE: Upstox's documented IPO API, `GET https://api.upstox.com/v2/ipos`
// (https://upstox.com/developer/api-documentation/get-ipos). It is an official,
// documented endpoint, read with an Upstox Analytics Token: a read-only token
// valid for one year that covers the IPO APIs and needs no static IP
// (https://upstox.com/developer/api-documentation/analytics-token/).
//
// Like the indices provider, with no token it reports UNAVAILABLE and says how
// to switch it on. It never scrapes NSE or an IPO blog, and never invents an
// IPO. The token travels in a header from this server only.
// ---------------------------------------------------------------------------

import type { IpoCalendarPort, IpoListing, IpoStatus } from "@jarvis/tools";
import { TtlCache, fetchJson } from "./freshness.js";

const SOURCE = "Upstox IPO API";
const ENDPOINT = "https://api.upstox.com/v2/ipos";
/** IPO lists change a few times a day; ten minutes keeps well inside any rate limit. */
const TTL_MS = 10 * 60 * 1000;
/** The API's page maximum, and how many pages one status may take. */
const RECORDS = 30;
const MAX_PAGES = 3;

interface UpstoxIpo {
  id?: string;
  symbol?: string | null;
  name?: string;
  status?: string;
  issue_type?: string;
  industry?: string | null;
  issue_size?: number | string | null;
  minimum_price?: number | string | null;
  maximum_price?: number | string | null;
  bidding_start_date?: string | null;
  bidding_end_date?: string | null;
  total_subscription?: number | string | null;
}

interface UpstoxIpoPage {
  status?: string;
  data?: UpstoxIpo[];
  meta_data?: { page?: { page_number?: number; total_pages?: number } };
}

export function upstoxTokenFrom(env: NodeJS.ProcessEnv = process.env): string | null {
  const token = env.UPSTOX_ANALYTICS_TOKEN?.trim();
  return token ? token : null;
}

const num = (value: unknown): number | null => {
  const n = typeof value === "number" ? value : typeof value === "string" && value.trim() !== "" ? Number(value) : NaN;
  return Number.isFinite(n) ? n : null;
};
/** A price of 0 means "not announced" in this API, never a free share. */
const price = (value: unknown): number | null => {
  const n = num(value);
  return n !== null && n > 0 ? n : null;
};
const day = (value: unknown): string | null =>
  typeof value === "string" && /^\d{4}-\d{2}-\d{2}/.test(value) ? value.slice(0, 10) : null;

/** One API row as an `IpoListing`. A row with no name is dropped, not guessed. */
export function mapUpstoxIpo(row: UpstoxIpo): IpoListing | null {
  const name = typeof row.name === "string" ? row.name.trim() : "";
  if (!name) return null;
  return {
    name,
    symbol: typeof row.symbol === "string" && row.symbol.trim() ? row.symbol.trim() : null,
    issueType: String(row.issue_type ?? "").toLowerCase() === "sme" ? "sme" : "mainboard",
    status: String(row.status ?? "").toLowerCase() || "unknown",
    industry: typeof row.industry === "string" && row.industry.trim() ? row.industry.trim() : null,
    issueSizeCr: price(row.issue_size),
    priceBandLow: price(row.minimum_price),
    priceBandHigh: price(row.maximum_price),
    openDate: day(row.bidding_start_date),
    closeDate: day(row.bidding_end_date),
    subscriptionTimes: num(row.total_subscription),
  };
}

type Fetch = typeof fetchJson;

export function createIpoCalendarPort(
  env: NodeJS.ProcessEnv = process.env,
  fetcher: Fetch = fetchJson
): IpoCalendarPort {
  const cache = new TtlCache<IpoListing[]>(TTL_MS, 16);

  async function readStatus(token: string, status: IpoStatus, issueType?: "mainboard" | "sme"): Promise<IpoListing[]> {
    const key = `${status}:${issueType ?? "all"}`;
    const hit = cache.get(key);
    if (hit && !hit.expired) return hit.value;
    const rows: IpoListing[] = [];
    for (let page = 1; page <= MAX_PAGES; page++) {
      const url =
        `${ENDPOINT}?status=${status}&records=${RECORDS}&page_number=${page}` +
        (issueType ? `&issue_type=${issueType === "sme" ? "sme" : "regular"}` : "");
      const body = await fetcher<UpstoxIpoPage>(url, {
        timeoutMs: 8000,
        headers: { Authorization: `Bearer ${token}` },
      });
      if (body.status && body.status !== "success") throw new Error("upstream error");
      for (const row of body.data ?? []) {
        const mapped = mapUpstoxIpo(row);
        if (mapped) rows.push(mapped);
      }
      const total = body.meta_data?.page?.total_pages ?? 1;
      if (page >= total || (body.data ?? []).length < RECORDS) break;
    }
    cache.set(key, rows);
    return rows;
  }

  return {
    async list({ statuses, issueType }) {
      const asOf = new Date().toISOString();
      const token = upstoxTokenFrom(env);
      if (!token) {
        return {
          data: null,
          source: SOURCE,
          asOf,
          reason:
            "No IPO data source is configured. Create a free Upstox Analytics Token (Upstox Developer Apps, " +
            "Analytics tab, Generate Token; valid for one year) and set UPSTOX_ANALYTICS_TOKEN in the API's .env, " +
            "then restart JARVIS.",
        };
      }
      try {
        const lists = await Promise.all(statuses.map((status) => readStatus(token, status, issueType)));
        // Open first, then upcoming, each by its opening date.
        const ipos = lists.flat().sort((a, b) => {
          const order = statuses.indexOf(a.status as IpoStatus) - statuses.indexOf(b.status as IpoStatus);
          return order !== 0 ? order : (a.openDate ?? "9999").localeCompare(b.openDate ?? "9999");
        });
        return { data: ipos, source: SOURCE, asOf };
      } catch (error) {
        const status = error instanceof Error ? /upstream (\d+)/.exec(error.message)?.[1] : undefined;
        return {
          data: null,
          source: SOURCE,
          asOf,
          reason:
            status === "401" || status === "403"
              ? "Upstox refused the IPO request. The UPSTOX_ANALYTICS_TOKEN may have expired or been revoked; generate a new one."
              : "The IPO data source could not be reached just now. Try again in a minute.",
        };
      }
    },
  };
}

export type UpstoxCheckResult =
  | { ok: true }
  | { ok: false; reason: "NOT_CONFIGURED" | "UNAUTHORIZED" | "HTTP_ERROR" | "UNREACHABLE"; httpStatus?: number };

/**
 * Integration Control Center — one read of the same documented IPO endpoint,
 * one record, to prove the token is accepted. Nothing is cached or changed.
 */
export async function checkUpstoxToken(
  env: NodeJS.ProcessEnv = process.env,
  fetcher: Fetch = fetchJson
): Promise<UpstoxCheckResult> {
  const token = upstoxTokenFrom(env);
  if (!token) return { ok: false, reason: "NOT_CONFIGURED" };
  try {
    const body = await fetcher<UpstoxIpoPage>(`${ENDPOINT}?status=open&records=1&page_number=1`, {
      timeoutMs: 8000,
      headers: { Authorization: `Bearer ${token}` },
    });
    if (body.status && body.status !== "success") return { ok: false, reason: "HTTP_ERROR" };
    return { ok: true };
  } catch (error) {
    const status = error instanceof Error ? /upstream (\d+)/.exec(error.message)?.[1] : undefined;
    if (status === "401" || status === "403") return { ok: false, reason: "UNAUTHORIZED", httpStatus: Number(status) };
    if (status) return { ok: false, reason: "HTTP_ERROR", httpStatus: Number(status) };
    return { ok: false, reason: "UNREACHABLE" };
  }
}
