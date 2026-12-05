// ============================================================
// REST CANDLES ON THE PAGE — which venue stands for a view, and how its
// candles join the live ones (journal chart; see hooks/useKlineBars.ts)
// ============================================================

import type { MarketType, Venue } from "@/lib/types/market";
import { isKlineVenue, type KlineBar, type KlineVenue } from "./types";

/** The venue whose REST candles stand for a view: Binance when it is in the set, else the first that has them. */
export function klineSource(venues: readonly Venue[], marketType: MarketType): KlineVenue | null {
  if (marketType === "forex") return null;
  const binance: KlineVenue = marketType === "spot" ? "binance-spot" : "binance-futures";
  if (venues.includes(binance)) return binance;
  return venues.find(isKlineVenue) ?? null;
}

/** A REST candle that ended this long before it was fetched is final; a later one may still have been forming. */
const SETTLE_MS = 5_000;

/**
 * The chart's candles from the REST candles and the page's own (oldest
 * first). Where only one has a candle, it is used. Where both have one:
 *   - for a set of venues the page's candle wins (it is that set's candle);
 *   - when the REST venue is the view's only venue, a finished REST candle
 *     replaces the page's copy, which may lack prints (the page joined it
 *     late, or was hidden), and the candle still forming at the fetch keeps
 *     the REST open and extremes and takes the page's close.
 */
export function mergeBars(
  rest: readonly KlineBar[],
  live: readonly KlineBar[],
  options: { sameVenue: boolean; fetchedAt: number; barMs: number }
): KlineBar[] {
  if (!rest.length) return [...live];
  if (!live.length) return [...rest];
  const byTime = new Map<number, KlineBar>();
  for (const bar of rest) byTime.set(bar.t, bar);
  for (const bar of live) {
    const r = byTime.get(bar.t);
    if (!r || !options.sameVenue) {
      byTime.set(bar.t, bar);
    } else if (r.t + options.barMs + SETTLE_MS > options.fetchedAt) {
      byTime.set(bar.t, { t: bar.t, o: r.o, h: Math.max(r.h, bar.h), l: Math.min(r.l, bar.l), c: bar.c });
    }
  }
  return [...byTime.values()].sort((a, b) => a.t - b.t);
}

/** Two loads of one view: the newer answer wins where both have a candle; at most `max`, newest kept. */
export function unionBars(older: readonly KlineBar[], newer: readonly KlineBar[], max: number): KlineBar[] {
  const byTime = new Map<number, KlineBar>();
  for (const bar of older) byTime.set(bar.t, bar);
  for (const bar of newer) byTime.set(bar.t, bar);
  return [...byTime.values()].sort((a, b) => a.t - b.t).slice(-max);
}
