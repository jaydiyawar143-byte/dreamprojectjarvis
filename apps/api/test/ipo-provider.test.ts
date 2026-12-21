import { describe, expect, it } from "vitest";
import { TradingAnalysisTool, type PriceHistoryPort } from "@jarvis/tools";
import { createIpoCalendarPort, mapUpstoxIpo } from "../src/services/providers/ipo-provider.js";

const row = {
  id: "yaashvi-jewellers-limited-ipo",
  symbol: "YAASHVI",
  name: "Yaashvi Jewellers IPO",
  status: "open",
  isin: "INE1T6L01010",
  issue_type: "sme",
  issue_size: 44,
  industry: "Diamond & Jewellery",
  minimum_price: 83,
  maximum_price: 83,
  bidding_start_date: "2026-05-25",
  bidding_end_date: "2026-05-27",
  total_subscription: "10.5",
};

const history: PriceHistoryPort = { daily: async () => ({ data: null, source: "test" }) };

describe("Upstox IPO provider", () => {
  it("maps a documented row, and reads a 0 price as not announced", () => {
    expect(mapUpstoxIpo(row)).toEqual({
      name: "Yaashvi Jewellers IPO",
      symbol: "YAASHVI",
      issueType: "sme",
      status: "open",
      industry: "Diamond & Jewellery",
      issueSizeCr: 44,
      priceBandLow: 83,
      priceBandHigh: 83,
      openDate: "2026-05-25",
      closeDate: "2026-05-27",
      subscriptionTimes: 10.5,
    });
    const upcoming = mapUpstoxIpo({ ...row, issue_type: "regular", minimum_price: 0, maximum_price: 0 });
    expect(upcoming?.issueType).toBe("mainboard");
    expect(upcoming?.priceBandHigh).toBeNull();
    expect(mapUpstoxIpo({ ...row, name: "" })).toBeNull();
  });

  it("makes no call without a token, and says how to set one", async () => {
    let calls = 0;
    const port = createIpoCalendarPort({}, (async () => {
      calls++;
      return {};
    }) as never);
    const result = await port.list({ statuses: ["open"] });
    expect(result.data).toBeNull();
    expect(result.reason).toContain("UPSTOX_ANALYTICS_TOKEN");
    expect(calls).toBe(0);
  });

  it("asks once per status with the token in a header, open before upcoming", async () => {
    const urls: string[] = [];
    const headers: Array<Record<string, string> | undefined> = [];
    const port = createIpoCalendarPort({ UPSTOX_ANALYTICS_TOKEN: "t0k" }, (async (
      url: string,
      options?: { headers?: Record<string, string> }
    ) => {
      urls.push(url);
      headers.push(options?.headers);
      const status = /status=(\w+)/.exec(url)![1];
      return {
        status: "success",
        data: [{ ...row, status, name: `${status} IPO` }],
        meta_data: { page: { page_number: 1, total_pages: 1 } },
      };
    }) as never);
    const result = await port.list({ statuses: ["open", "upcoming"], issueType: "mainboard" });
    expect(result.data?.map((ipo) => ipo.name)).toEqual(["open IPO", "upcoming IPO"]);
    expect(urls.every((url) => url.startsWith("https://api.upstox.com/v2/ipos?") && url.includes("issue_type=regular"))).toBe(true);
    expect(urls.some((url) => url.includes("t0k"))).toBe(false);
    expect(headers[0]).toEqual({ Authorization: "Bearer t0k" });
  });

  it("names an expired token, and invents nothing when the source fails", async () => {
    const port = createIpoCalendarPort({ UPSTOX_ANALYTICS_TOKEN: "old" }, (async () => {
      throw new Error("upstream 401");
    }) as never);
    const result = await port.list({ statuses: ["upcoming"] });
    expect(result.data).toBeNull();
    expect(result.reason).toContain("expired");
  });
});

describe("trading.analyze ipo_list", () => {
  const listings = [mapUpstoxIpo(row)!];

  it("lists open and upcoming IPOs by default, for the aliases a model sends", async () => {
    const asked: unknown[] = [];
    const tool = new TradingAnalysisTool(history, undefined, undefined, {
      list: async (query) => {
        asked.push(query);
        return { data: listings, source: "test", asOf: "2026-12-21T10:00:00.000Z" };
      },
    });
    for (const action of ["ipo_list", "ipos", "upcoming_ipos", "ipo-analysis"]) {
      const result = await tool.execute({ action }, { userId: "u1" } as never);
      expect(result.success).toBe(true);
      expect(JSON.stringify(result.data)).toContain("Yaashvi Jewellers IPO");
    }
    expect(asked[0]).toEqual({ statuses: ["open", "upcoming"] });
  });

  it("passes status and issue type, and refuses an unknown status", async () => {
    let asked: unknown;
    const tool = new TradingAnalysisTool(history, undefined, undefined, {
      list: async (query) => {
        asked = query;
        return { data: [], source: "test", asOf: "now" };
      },
    });
    await tool.execute({ action: "ipo_list", status: "new, current", issueType: "SME" }, { userId: "u1" } as never);
    expect(asked).toEqual({ statuses: ["upcoming", "open"], issueType: "sme" });
    expect((await tool.execute({ action: "ipo_list", status: "hot" }, { userId: "u1" } as never)).success).toBe(false);
  });

  it("passes the source's reason on as an ordinary reply, never a list from memory", async () => {
    const tool = new TradingAnalysisTool(history, undefined, undefined, {
      list: async () => ({ data: null, source: "test", asOf: "now", reason: "No IPO data source is configured." }),
    });
    const result = await tool.execute({ action: "ipo_list" }, { userId: "u1" } as never);
    expect(result.success).toBe(true);
    expect(result.data).toMatchObject({ available: false, reason: "No IPO data source is configured." });
  });
});
