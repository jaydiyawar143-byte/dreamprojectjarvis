// Daily candles for NSE/BSE from Yahoo Finance's public chart endpoint.
// The endpoint is unofficial: it needs no key and may change or rate-limit.
import type { Candle } from "@jarvis/core";
import type { PriceHistoryPort } from "@jarvis/tools";
import { fetchJson } from "./freshness.js";

const SOURCE = "Yahoo Finance";
const INDICES: Record<string, string> = { NIFTY: "^NSEI", BANKNIFTY: "^NSEBANK", SENSEX: "^BSESN",
  NIFTYBANK: "^NSEBANK", NIFTYIT: "^CNXIT", NIFTYAUTO: "^CNXAUTO", NIFTYPHARMA: "^CNXPHARMA",
  NIFTYFMCG: "^CNXFMCG", NIFTYMETAL: "^CNXMETAL", NIFTYREALTY: "^CNXREALTY",
  NIFTYENERGY: "^CNXENERGY", NIFTYPSUBANK: "^CNXPSUBANK", NIFTYINFRA: "^CNXINFRA" };

interface ChartResponse {
  chart?: {
    result?: Array<{
      timestamp?: number[];
      indicators?: { quote?: Array<Record<"open" | "high" | "low" | "close" | "volume", Array<number | null>>> };
    }>;
  };
}

export function parseYahooChart(body: ChartResponse): Candle[] {
  const result = body.chart?.result?.[0];
  const quote = result?.indicators?.quote?.[0];
  if (!result?.timestamp || !quote) return [];
  const candles: Candle[] = [];
  result.timestamp.forEach((seconds, i) => {
    const open = quote.open[i];
    const high = quote.high[i];
    const low = quote.low[i];
    const close = quote.close[i];
    // A holiday or a gap comes back as nulls; skip it rather than invent a price.
    if (open == null || high == null || low == null || close == null) return;
    // IST is UTC+5:30: the session date in India, not in UTC.
    const date = new Date((seconds + 19800) * 1000).toISOString().slice(0, 10);
    candles.push({ date, open, high, low, close, volume: quote.volume[i] ?? 0 });
  });
  return candles;
}

export function createPriceHistoryPort(): PriceHistoryPort {
  return {
    async daily(symbol, exchange) {
      const ticker = INDICES[symbol] ?? `${symbol}.${exchange === "BSE" ? "BO" : "NS"}`;
      const url =
        `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(ticker)}` +
        `?range=2y&interval=1d`;
      try {
        const data = parseYahooChart(await fetchJson<ChartResponse>(url, { timeoutMs: 10000 }));
        if (data.length === 0) return { data: null, source: SOURCE, reason: `No price history for ${symbol}.` };
        return { data, source: SOURCE };
      } catch {
        return { data: null, source: SOURCE, reason: "Price history could not be fetched. Check the symbol." };
      }
    },
  };
}
