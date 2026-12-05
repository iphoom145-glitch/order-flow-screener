// ============================================================
// CANDLE HISTORY
// Finished 1-minute footprint candles in a compact form. The headless
// exporter keeps a rolling week of them on disk (candleArchive.ts) and the
// dashboard loads them back (GET /api/chart-history), so a reload, a hidden
// tab or a closed browser no longer empties the chart. Other timeframes are
// built from the minutes, which is exact: every footprint figure adds up,
// except the largest print, which is a maximum.
// ============================================================

import type { StoreApi } from "zustand";
import { createEmptyCandle } from "@/lib/engine/orderFlowEngine";
import type { TerminalStore } from "@/lib/store/terminalStore";
import type { FootprintCandle, FootprintLevel, Timeframe, Venue } from "@/lib/types/market";

export const MINUTE_MS = 60_000;

const TIMEFRAME_MINUTES: Record<Timeframe, number> = { "1m": 1, "5m": 5, "15m": 15, "30m": 30, "1h": 60, "4h": 240 };

export const timeframeMs = (timeframe: Timeframe): number => TIMEFRAME_MINUTES[timeframe] * MINUTE_MS;

export const isTimeframe = (value: unknown): value is Timeframe =>
  typeof value === "string" && Object.prototype.hasOwnProperty.call(TIMEFRAME_MINUTES, value);

export const SYMBOL_PATTERN = /^[A-Z0-9]{2,20}$/;
export const VENUES_KEY_PATTERN = /^[0-9a-f]{8}$/;

/** One price row: [price, bid volume, ask volume, buy prints, sell prints, largest print]. */
export type LevelRow = [number, number, number, number, number, number];

/** One finished minute, as stored. */
export interface CandleRecord {
  t: number; // open time, ms
  o: number;
  h: number;
  l: number;
  c: number;
  v: number; // volume
  d: number; // delta: buy − sell volume
  n: number; // prints
  vv: Partial<Record<Venue, number>>; // volume by venue
  lv: LevelRow[]; // ascending price
  /** The recorder was not listening for the whole minute (it started during it). */
  p?: 1;
}

/** A candle of the requested timeframe, built from recorded minutes. */
export interface HistoryCandle extends CandleRecord {
  /** Minutes recorded in it. */
  m: number;
  /** Finished, and every one of its minutes was recorded in full. */
  full: boolean;
  /** Still open: the page builds the rest of it from live prints. */
  open: boolean;
}

const round8 = (x: number): number => Math.round(x * 1e8) / 1e8;

function imbalanceOf(bid: number, ask: number, threshold: number): FootprintLevel["imbalance"] {
  if (bid > 0 && ask / bid >= threshold) return "ask";
  if (ask > 0 && bid / ask >= threshold) return "bid";
  return "neutral";
}

function insertSorted(prices: number[], price: number): void {
  let lo = 0;
  let hi = prices.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (prices[mid] < price) lo = mid + 1;
    else hi = mid;
  }
  if (prices[lo] !== price) prices.splice(lo, 0, price);
}

/** A finished candle in its stored form. */
export function encodeCandle(candle: FootprintCandle, partial = false): CandleRecord {
  const lv: LevelRow[] = [];
  for (const price of candle.sortedPrices) {
    const level = candle.levels.get(price);
    if (level) lv.push([price, round8(level.bidVolume), round8(level.askVolume), level.buyTrades, level.sellTrades, round8(level.maxTradeSize)]);
  }
  const vv: Partial<Record<Venue, number>> = {};
  for (const [venue, volume] of Object.entries(candle.venueVolumes) as [Venue, number][]) {
    if (volume) vv[venue] = round8(volume);
  }
  const record: CandleRecord = {
    t: candle.openTime,
    o: candle.open,
    h: candle.high,
    l: candle.low,
    c: candle.close,
    v: round8(candle.volume),
    d: round8(candle.delta),
    n: candle.tradeCount,
    vv,
    lv,
  };
  if (partial) record.p = 1;
  return record;
}

const finite = (x: unknown): boolean => typeof x === "number" && Number.isFinite(x);

/** Checks a record read from disk. */
export function isCandleRecord(value: unknown): value is CandleRecord {
  if (!value || typeof value !== "object") return false;
  const r = value as Record<string, unknown>;
  if (![r.t, r.o, r.h, r.l, r.c, r.v, r.d, r.n].every(finite)) return false;
  if ((r.t as number) % MINUTE_MS !== 0) return false;
  if (!r.vv || typeof r.vv !== "object" || !Object.values(r.vv).every(finite)) return false;
  return Array.isArray(r.lv) && r.lv.every((row) => Array.isArray(row) && row.length === 6 && row.every(finite));
}

/**
 * Candles of `timeframe` from recorded minutes (one record per minute, any
 * order). A candle still open at `now` keeps only the minutes that ended by
 * `openBefore`, so the page can add its own prints to it without counting
 * any print twice.
 */
export function buildCandles(minutes: CandleRecord[], timeframe: Timeframe, now: number, openBefore = now): HistoryCandle[] {
  const span = timeframeMs(timeframe);
  type Bucket = { candle: HistoryCandle; rows: Map<number, LevelRow>; partial: boolean };
  const buckets = new Map<number, Bucket>();
  for (const minute of [...minutes].sort((a, b) => a.t - b.t)) {
    const start = Math.floor(minute.t / span) * span;
    const open = start + span > now;
    if (open && minute.t + MINUTE_MS > openBefore) continue;
    let bucket = buckets.get(start);
    if (!bucket) {
      bucket = {
        candle: { t: start, o: minute.o, h: minute.h, l: minute.l, c: minute.c, v: 0, d: 0, n: 0, vv: {}, lv: [], m: 0, full: false, open },
        rows: new Map(),
        partial: false,
      };
      buckets.set(start, bucket);
    }
    const candle = bucket.candle;
    if (minute.h > candle.h) candle.h = minute.h;
    if (minute.l < candle.l) candle.l = minute.l;
    candle.c = minute.c;
    candle.v += minute.v;
    candle.d += minute.d;
    candle.n += minute.n;
    for (const [venue, volume] of Object.entries(minute.vv) as [Venue, number][]) {
      candle.vv[venue] = (candle.vv[venue] ?? 0) + volume;
    }
    for (const row of minute.lv) {
      const sum = bucket.rows.get(row[0]);
      if (!sum) {
        bucket.rows.set(row[0], [...row] as LevelRow);
      } else {
        sum[1] += row[1];
        sum[2] += row[2];
        sum[3] += row[3];
        sum[4] += row[4];
        if (row[5] > sum[5]) sum[5] = row[5];
      }
    }
    candle.m++;
    if (minute.p) bucket.partial = true;
  }

  const minutesPerCandle = span / MINUTE_MS;
  return [...buckets.values()]
    .sort((a, b) => a.candle.t - b.candle.t)
    .map(({ candle, rows, partial }) => {
      candle.v = round8(candle.v);
      candle.d = round8(candle.d);
      for (const venue of Object.keys(candle.vv) as Venue[]) candle.vv[venue] = round8(candle.vv[venue]!);
      candle.lv = [...rows.values()]
        .sort((a, b) => a[0] - b[0])
        .map(([price, bid, ask, buys, sells, largest]): LevelRow => [price, round8(bid), round8(ask), buys, sells, largest]);
      candle.full = !candle.open && !partial && candle.m === minutesPerCandle;
      if (partial) candle.p = 1;
      return candle;
    });
}

/** A stored candle back as a chart candle; imbalances use the page's threshold. */
export function decodeCandle(record: CandleRecord, timeframe: Timeframe, imbalanceThreshold: number): FootprintCandle {
  const candle = createEmptyCandle(record.t, timeframe);
  candle.open = record.o;
  candle.high = record.h;
  candle.low = record.l;
  candle.close = record.c;
  candle.volume = record.v;
  candle.delta = record.d;
  candle.tradeCount = record.n;
  candle.venueVolumes = { ...record.vv };
  for (const [price, bid, ask, buys, sells, largest] of record.lv) {
    const level: FootprintLevel = {
      price,
      bidVolume: bid,
      askVolume: ask,
      totalVolume: round8(bid + ask),
      delta: round8(ask - bid),
      tradeCount: buys + sells,
      buyTrades: buys,
      sellTrades: sells,
      maxTradeSize: largest,
      imbalance: imbalanceOf(bid, ask, imbalanceThreshold),
      isHighVolume: false,
      zScore: 0,
    };
    candle.levels.set(price, level);
    candle.sortedPrices.push(price);
    if (level.totalVolume > candle.maxVolumeAtLevel) candle.maxVolumeAtLevel = level.totalVolume;
  }
  return candle;
}

/** Adds `part`, the earlier minutes of the same candle, into `candle` in place. */
export function mergeEarlierPart(candle: FootprintCandle, part: FootprintCandle, imbalanceThreshold: number): void {
  if (part.tradeCount === 0) return;
  const hadPrints = candle.tradeCount > 0;
  candle.open = part.open;
  if (part.high > candle.high) candle.high = part.high;
  if (part.low < candle.low) candle.low = part.low;
  if (!hadPrints) candle.close = part.close;
  candle.volume += part.volume;
  candle.delta += part.delta;
  candle.tradeCount += part.tradeCount;
  for (const [venue, volume] of Object.entries(part.venueVolumes) as [Venue, number][]) {
    candle.venueVolumes[venue] = (candle.venueVolumes[venue] ?? 0) + volume;
  }
  for (const price of part.sortedPrices) {
    const add = part.levels.get(price);
    if (!add) continue;
    let level = candle.levels.get(price);
    if (!level) {
      level = { ...add };
      candle.levels.set(price, level);
      insertSorted(candle.sortedPrices, price);
    } else {
      level.bidVolume += add.bidVolume;
      level.askVolume += add.askVolume;
      level.totalVolume += add.totalVolume;
      level.delta = level.askVolume - level.bidVolume;
      level.tradeCount += add.tradeCount;
      level.buyTrades += add.buyTrades;
      level.sellTrades += add.sellTrades;
      if (add.maxTradeSize > level.maxTradeSize) level.maxTradeSize = add.maxTradeSize;
    }
    level.imbalance = imbalanceOf(level.bidVolume, level.askVolume, imbalanceThreshold);
    if (level.totalVolume > candle.maxVolumeAtLevel) candle.maxVolumeAtLevel = level.totalVolume;
  }
}

/** Short, order-independent id of a venue set (FNV-1a), so minutes recorded for one set are never shown for another. */
export function venueSetKey(venues: readonly string[]): string {
  const text = [...venues].sort().join(",");
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

/** Folder of one recorded stream: symbol, venue set and price step. */
export function streamName(symbol: string, venuesKey: string, tick: number): string {
  return `${symbol}/${venuesKey}-t${String(Number(tick.toPrecision(6))).replace(".", "p")}`;
}

/**
 * Calls `onFinished(candle, tick)` whenever the store closes a candle or
 * amends the one that just closed (a late print). Returns the unsubscribe.
 */
export function watchFinishedCandles(
  store: StoreApi<TerminalStore>,
  onFinished: (candle: FootprintCandle, tick: number) => void
): () => void {
  let last: FootprintCandle | undefined;
  return store.subscribe((state, previous) => {
    if (state.candles === previous.candles) return;
    const newest = state.candles[state.candles.length - 1];
    if (!newest || newest === last) return;
    last = newest;
    onFinished(newest, state.tickSize);
  });
}
