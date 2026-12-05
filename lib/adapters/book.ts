// Shared order-book helpers for exchange adapters.

import type { BaseExchangeAdapter } from "./base";
import type { NormalizedOrderBook, OrderBookLevel, Venue } from "@/lib/types/market";

/** Apply [price, size, ...] deltas to a book side; a size of 0 removes the level. */
export function applyLevels(side: Map<number, number>, levels: ReadonlyArray<ReadonlyArray<string>>, multiplier: number) {
  for (const level of levels) {
    const price = parseFloat(level[0]);
    const qty = parseFloat(level[1]) * multiplier;
    if (!Number.isFinite(price)) continue;
    if (!(qty > 0)) side.delete(price);
    else side.set(price, qty);
  }
}
/** Bitget v2 trades are objects; older payloads were [ts, price, size, side, tradeId] arrays. */
export function parseBitgetTrades(data: unknown[]): { ts: string; price: string; size: string; side: string; tradeId: string }[] {
  return data.map((t) => {
    if (Array.isArray(t)) {
      const [ts, price, size, side, tradeId] = t as string[];
      return { ts, price, size, side, tradeId: tradeId ?? ts };
    }
    const o = t as { ts: string; price: string; size: string; side: string; tradeId?: string };
    return { ...o, tradeId: o.tradeId ?? o.ts };
  });
}

/** Levels kept per side. Deep enough for the resting-liquidity heatmap. */
export const BOOK_DEPTH = 200;

export function emitBook(
  adapter: BaseExchangeAdapter & { venue: Venue; symbol: string },
  bidsMap: Map<number, number>,
  asksMap: Map<number, number>,
  emitFn: (book: NormalizedOrderBook) => void
) {
  const bids: OrderBookLevel[] = [...bidsMap.entries()]
    .sort((a, b) => b[0] - a[0])
    .slice(0, BOOK_DEPTH)
    .map(([price, size]) => ({ price, size, venue: adapter.venue }));
  const asks: OrderBookLevel[] = [...asksMap.entries()]
    .sort((a, b) => a[0] - b[0])
    .slice(0, BOOK_DEPTH)
    .map(([price, size]) => ({ price, size, venue: adapter.venue }));
  emitFn({ venue: adapter.venue, symbol: adapter.symbol, timestamp: Date.now(), localTimestamp: Date.now(), bids, asks });
}

/**
 * The prices of one book side, best first, kept in order as single levels
 * come and go. For feeds that send one level per message (Kraken Futures:
 * about 900 a second for BTC, ~1,500 levels a side), where sorting the whole
 * side for every message was most of the exporter's CPU.
 */
export class SortedPrices {
  private prices: number[] = [];

  constructor(private readonly descending: boolean) {}

  get size(): number {
    return this.prices.length;
  }

  clear(): void {
    this.prices = [];
  }

  /** Start over from these prices, in any order. */
  reset(prices: Iterable<number>): void {
    this.prices = Array.from(prices).sort(this.descending ? (a, b) => b - a : (a, b) => a - b);
  }

  /** Where `price` is, or would go. */
  private position(price: number): number {
    let lo = 0;
    let hi = this.prices.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      const p = this.prices[mid];
      if (this.descending ? p > price : p < price) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  add(price: number): void {
    const i = this.position(price);
    if (this.prices[i] !== price) this.prices.splice(i, 0, price);
  }

  remove(price: number): void {
    const i = this.position(price);
    if (this.prices[i] === price) this.prices.splice(i, 1);
  }

  /** The best `n` levels, sized from `sizes`. */
  top(n: number, sizes: ReadonlyMap<number, number>, venue: Venue): OrderBookLevel[] {
    const count = Math.min(n, this.prices.length);
    const levels: OrderBookLevel[] = new Array(count);
    for (let i = 0; i < count; i++) {
      const price = this.prices[i];
      levels[i] = { price, size: sizes.get(price) as number, venue };
    }
    return levels;
  }
}

/** emitBook for sides kept in order by SortedPrices: the same book, no sort. */
export function emitSortedBook(
  adapter: BaseExchangeAdapter & { venue: Venue; symbol: string },
  bidsMap: ReadonlyMap<number, number>,
  bidOrder: SortedPrices,
  asksMap: ReadonlyMap<number, number>,
  askOrder: SortedPrices,
  emitFn: (book: NormalizedOrderBook) => void
) {
  // The order follows the map only through its owner's updates; if a side
  // changed some other way, rebuild its order from the map.
  if (bidOrder.size !== bidsMap.size) bidOrder.reset(bidsMap.keys());
  if (askOrder.size !== asksMap.size) askOrder.reset(asksMap.keys());
  const bids = bidOrder.top(BOOK_DEPTH, bidsMap, adapter.venue);
  const asks = askOrder.top(BOOK_DEPTH, asksMap, adapter.venue);
  emitFn({ venue: adapter.venue, symbol: adapter.symbol, timestamp: Date.now(), localTimestamp: Date.now(), bids, asks });
}
