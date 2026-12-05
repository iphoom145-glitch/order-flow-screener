// ============================================================
// REST CANDLES — shared types (server: lib/klines/rest.ts, GET /api/klines;
// page: lib/klines/merge.ts, hooks/useKlineBars.ts)
// ============================================================

import type { Venue } from "@/lib/types/market";

/** One candle: open time (ms, aligned to the timeframe) and OHLC. No volume by price, so no footprint. */
export interface KlineBar {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
}

/** Venues whose public REST candles are wired. Other spot venues and FX have none here: the chart keeps its live candles. */
export const KLINE_VENUES = [
  "binance-futures",
  "bybit-futures",
  "okx-futures",
  "hyperliquid",
  "bitget-futures",
  "deribit",
  "gate-futures",
  "kucoin-futures",
  "kraken-futures",
  "htx-futures",
  "binance-spot",
  "bybit-spot",
  "okx-spot",
] as const satisfies readonly Venue[];

export type KlineVenue = (typeof KLINE_VENUES)[number];

export const isKlineVenue = (venue: string): venue is KlineVenue => (KLINE_VENUES as readonly string[]).includes(venue);

export const KLINE_LABEL: Record<KlineVenue, string> = {
  "binance-futures": "Binance",
  "bybit-futures": "Bybit",
  "okx-futures": "OKX",
  hyperliquid: "Hyperliquid",
  "bitget-futures": "Bitget",
  deribit: "Deribit",
  "gate-futures": "Gate",
  "kucoin-futures": "KuCoin",
  "kraken-futures": "Kraken",
  "htx-futures": "HTX",
  "binance-spot": "Binance spot",
  "bybit-spot": "Bybit spot",
  "okx-spot": "OKX spot",
};

/** Most candles one answer of GET /api/klines holds. */
export const MAX_KLINES = 1000;
