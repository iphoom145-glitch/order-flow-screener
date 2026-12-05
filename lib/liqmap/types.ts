// ============================================================
// LIQUIDATION MAP — shared types (server and browser)
// The map is built from the exporter's research archive: one line per
// minute with price, taker flow, open interest per venue and the
// liquidations the feeds reported.
// ============================================================

import type { Venue } from "@/lib/types/market";

/** Perpetual venues, named as the archive names them. */
export const LIQ_VENUES = ["binance", "bybit", "okx", "hyperliquid", "bitget", "deribit", "gate", "kucoin", "kraken", "htx"] as const;
export type LiqVenue = (typeof LIQ_VENUES)[number];

export const LIQ_VENUE_LABEL: Record<LiqVenue, string> = {
  binance: "Binance", bybit: "Bybit", okx: "OKX", hyperliquid: "Hyperliquid", bitget: "Bitget",
  deribit: "Deribit", gate: "Gate", kucoin: "KuCoin", kraken: "Kraken", htx: "HTX",
};

/** The app's venue id for each archive venue (for logos and colours). */
export const LIQ_VENUE_APP: Record<LiqVenue, Venue> = {
  binance: "binance-futures", bybit: "bybit-futures", okx: "okx-futures", hyperliquid: "hyperliquid",
  bitget: "bitget-futures", deribit: "deribit", gate: "gate-futures", kucoin: "kucoin-futures",
  kraken: "kraken-futures", htx: "htx-futures",
};

export function isLiqVenue(value: unknown): value is LiqVenue {
  return typeof value === "string" && (LIQ_VENUES as readonly string[]).includes(value);
}

/** One reported liquidation. `side` is the position that was closed. */
export interface LiqEvent {
  t: number;
  venue: LiqVenue;
  side: "long" | "short";
  price: number;
  usd: number;
}

/** One archived minute, trimmed to what the map needs. */
export interface LiqMinute {
  t: number; // minute open, ms
  o: number;
  h: number;
  l: number;
  c: number;
  /** Volume-weighted price of the minute (its close when nothing traded). */
  vwap: number;
  /** Traded USD volume of the minute (weights the VWAP and taker share over a step). */
  volumeUSD: number;
  /** Taker buys' share of the minute's USD volume (0.5 when nothing traded). */
  buyShare: number;
  /** Total open interest of the ten venues, USD. */
  oiUSD: number | null;
  /** Each venue's share of that open interest, in LIQ_VENUES order; null when the line has none. */
  oiShare: number[] | null;
  /** Liquidations the feeds reported in the minute, USD. */
  liqLongUSD: number;
  liqShortUSD: number;
  /** Reported liquidations per venue (both sides), USD, in LIQ_VENUES order; null when none. */
  liqByVenue: number[] | null;
  /** The archive lists this minute's liquidations one by one (with price, side and venue). */
  listed: boolean;
}

/** GET /api/liquidation-map. Columns keep the payload small. */
export interface LiqMapPayload {
  available: boolean;
  /** Why the map is not available (no archive folder, no data for the symbol). */
  reason?: string;
  symbol?: string;
  venues?: readonly LiqVenue[];
  minutes?: {
    t: number[];
    o: number[];
    h: number[];
    l: number[];
    c: number[];
    vwap: number[];
    vol: number[];
    buy: number[];
    oi: (number | null)[];
    share: (number[] | null)[];
    liqL: number[];
    liqS: number[];
    liqV: (number[] | null)[];
    /** 1 where the minute lists its liquidations one by one. */
    listed: number[];
  };
  /** Individual liquidations of the listed minutes: [t, venue index, 1 long / -1 short, price, usd]. */
  events?: [number, number, number, number, number][];
}

export function minutesFromPayload(m: NonNullable<LiqMapPayload["minutes"]>): LiqMinute[] {
  return m.t.map((t, i) => ({
    t,
    o: m.o[i],
    h: m.h[i],
    l: m.l[i],
    c: m.c[i],
    vwap: m.vwap[i],
    volumeUSD: m.vol?.[i] ?? 0,
    buyShare: m.buy[i],
    oiUSD: m.oi[i],
    oiShare: m.share[i],
    liqLongUSD: m.liqL[i],
    liqShortUSD: m.liqS[i],
    liqByVenue: m.liqV[i],
    listed: m.listed?.[i] === 1,
  }));
}

export function eventsFromPayload(events: NonNullable<LiqMapPayload["events"]>): LiqEvent[] {
  return events
    .filter(([, venue]) => venue >= 0 && venue < LIQ_VENUES.length)
    .map(([t, venue, side, price, usd]) => ({ t, venue: LIQ_VENUES[venue], side: side > 0 ? "long" : "short", price, usd }));
}
