// ============================================================
// MINUTE ARCHIVE (Node only: the headless exporter)
// One line per finished minute of the exporter's flow, kept for research:
//
//   <dir>/<SYMBOL>/<YYYY-MM-DD>.jsonl      (the UTC day of the minute)
//
// A line holds the minute's executed flow, big prints, liquidations and
// open interest (from MinuteFlow), the state sampled when it was written
// (prices, open interest and funding by venue, basis, book, venues) and the
// events of that minute. Minutes that closed before this run was connected
// (known only from the history saved before a restart) or that are written
// late (catching up) get no state sample. Nothing is deleted.
// ============================================================

import { lastRecordTime, type CandleArchive } from "@/lib/history/candleArchive";
import {
  MINUTE_MS,
  round,
  venueName,
  type MinuteBucket,
  type OrderflowSnapshot,
  type SnapshotEvent,
} from "./orderflowSnapshot";

/** A minute is written this long after it closed, so late prints and liquidations land first. */
export const DEFAULT_SETTLE_MS = 15_000;
/** Minutes written later than this after they closed (catching up) get no state sample. */
export const STATE_MAX_AGE_MS = 2 * MINUTE_MS;
/** MinuteFlow keeps 25 h; older minutes can no longer be written. */
const CATCH_UP_LIMIT_MS = 25 * 60 * MINUTE_MS;

/** What the exporter knew right after the minute closed. */
export interface MinuteState {
  /** When it was sampled (ms). */
  at: number;
  price: OrderflowSnapshot["price"];
  derivatives: OrderflowSnapshot["derivatives"];
  book: OrderflowSnapshot["book"];
  venues: OrderflowSnapshot["venueTable"];
  /** Venues with no message for 30 s. */
  stale: OrderflowSnapshot["venues"]["stale"];
  feedLagMs: number | null;
}

export interface MinuteRecord {
  v: 1;
  /** Minute open, ms UTC. */
  t: number;
  /** The exporter was stopped or still connecting during part of this minute. */
  p?: 1;
  /** The feed was live during the minute. */
  covered: boolean;
  /** Prices of the minute's prints; null when there were none. */
  open: number | null;
  high: number | null;
  low: number | null;
  close: number | null;
  /** Executed volume in BTC (base) and USD, taker side. */
  volumeBase: number;
  buyBase: number;
  sellBase: number;
  deltaBase: number;
  volumeUSD: number;
  buyUSD: number;
  sellUSD: number;
  trades: number;
  /** Prints of at least `bigPrintUSD`. */
  bigPrintUSD: number;
  bigCount: number;
  bigBuyUSD: number;
  bigSellUSD: number;
  /** Positions liquidated: "long" sells, "short" buys. */
  liqLongUSD: number;
  liqShortUSD: number;
  liqLongCount: number;
  liqShortCount: number;
  liqQtyBase: number;
  liqByVenueUSD: Record<string, number>;
  largestLiq: { side: string; usd: number; price: number; qtyBase: number; venue: string; tMs: number } | null;
  /**
   * The minute's liquidations one by one, oldest first. Absent when not all
   * of them were seen (minutes from before a restart); lines written before
   * 2026-11-30 do not have it either.
   */
  liqs?: { tMs: number; venue: string; side: string; price: number; usd: number; qtyBase: number }[];
  /** Open interest (USD, all venues) at the minute's last sample. */
  oiUSD: number | null;
  state: MinuteState | null;
  /** The snapshot's events (icebergs, absorption, stacked imbalances, big prints, liquidation clusters, alerts) in this minute. */
  events: SnapshotEvent[];
}

const finite = (value: number): number | null => (Number.isFinite(value) ? value : null);
const base = (value: number): number => round(value, 8) ?? 0;
const usd = (value: number): number => round(value, 2) ?? 0;

/** The state part of a line, from a snapshot taken at `at`. */
export function minuteState(snapshot: OrderflowSnapshot, at: number): MinuteState {
  return {
    at,
    price: snapshot.price,
    derivatives: snapshot.derivatives,
    book: snapshot.book,
    venues: snapshot.venueTable,
    stale: snapshot.venues.stale,
    feedLagMs: snapshot.health.feedLagMs,
  };
}

/** Events that happened in the minute opening at `t`, oldest first. */
export function eventsIn(events: readonly SnapshotEvent[], t: number): SnapshotEvent[] {
  return events.filter((e) => e.tMs >= t && e.tMs < t + MINUTE_MS).sort((a, b) => a.tMs - b.tMs);
}

export function encodeMinute(
  bucket: MinuteBucket,
  options: { partial: boolean; bigPrintUSD: number; state: MinuteState | null; events: SnapshotEvent[] }
): MinuteRecord {
  const liqByVenueUSD: Record<string, number> = {};
  for (const [venue, amount] of bucket.liqVenueUSD) liqByVenueUSD[venueName(venue)] = usd(amount);
  const largest = bucket.largestLiq;
  const record: MinuteRecord = {
    v: 1,
    t: bucket.start,
    covered: bucket.covered,
    open: bucket.open,
    high: finite(bucket.high),
    low: finite(bucket.low),
    close: bucket.close,
    volumeBase: base(bucket.volume),
    buyBase: base(bucket.buy),
    sellBase: base(bucket.sell),
    deltaBase: base(bucket.buy - bucket.sell),
    volumeUSD: usd(bucket.quote),
    buyUSD: usd(bucket.buyQuote),
    sellUSD: usd(bucket.sellQuote),
    trades: bucket.trades,
    bigPrintUSD: options.bigPrintUSD,
    bigCount: bucket.bigCount,
    bigBuyUSD: usd(bucket.bigBuyUSD),
    bigSellUSD: usd(bucket.bigSellUSD),
    liqLongUSD: usd(bucket.liqLongUSD),
    liqShortUSD: usd(bucket.liqShortUSD),
    liqLongCount: bucket.liqLongCount,
    liqShortCount: bucket.liqShortCount,
    liqQtyBase: base(bucket.liqQty),
    liqByVenueUSD,
    largestLiq: largest
      ? {
          side: largest.side,
          usd: usd(largest.quoteVolume > 0 ? largest.quoteVolume : largest.price * largest.quantity),
          price: largest.price,
          qtyBase: base(largest.quantity),
          venue: venueName(largest.venue),
          tMs: largest.timestamp,
        }
      : null,
    oiUSD: round(bucket.oiUSD, 2),
    state: options.state,
    events: options.events,
  };
  if (options.partial) record.p = 1;
  if (bucket.liqList) {
    record.liqs = [...bucket.liqList]
      .sort((a, b) => a.timestamp - b.timestamp)
      .map((l) => ({
        tMs: l.timestamp,
        venue: venueName(l.venue),
        side: l.side,
        price: l.price,
        usd: usd(l.quoteVolume > 0 ? l.quoteVolume : l.price * l.quantity),
        qtyBase: base(l.quantity),
      }));
  }
  return record;
}

/** The exporter, as the recorder sees it. */
export interface MinuteSource {
  /** The recorded minute that opened at `start`, if any. */
  flowMinute(start: number): MinuteBucket | undefined;
  /** Start of the first minute the feed was live (restored history included), or null. */
  readonly flowCoveredSince: number | null;
  readonly bigPrintUSD: number;
  snapshot(now: number): OrderflowSnapshot;
}

export interface MinuteRecorderOptions {
  /** Minutes overlapping [gapFrom, gapTo) are marked partial: the exporter was stopped or still connecting. */
  gapFrom: number;
  gapTo: number;
  settleMs?: number;
  onError?: (error: unknown) => void;
}

/**
 * Writes each finished minute once, `settleMs` after it closed. It carries
 * on after the last minute already in the archive, so a restart neither
 * repeats nor skips minutes the saved history still holds; a failed write
 * is tried again on the next tick.
 */
export class MinuteRecorder {
  /** The first minute not written yet. */
  private next: number | null = null;
  private busy: Promise<void> | null = null;
  private readonly settleMs: number;

  constructor(
    private readonly archive: CandleArchive,
    private readonly symbol: string,
    private readonly source: MinuteSource,
    private readonly options: MinuteRecorderOptions
  ) {
    this.settleMs = options.settleMs ?? DEFAULT_SETTLE_MS;
  }

  /** Picks up after the archive's last minute, or at the first live minute; returns that last minute. */
  async resume(now: number): Promise<number | null> {
    let last: number | null = null;
    try {
      last = await lastRecordTime(this.archive.dir, this.symbol);
    } catch (error) {
      this.options.onError?.(error);
    }
    const thisMinute = Math.floor(now / MINUTE_MS) * MINUTE_MS;
    this.next = last !== null ? last + MINUTE_MS : (this.source.flowCoveredSince ?? thisMinute);
    return last;
  }

  /** Writes every minute that closed at least `settleMs` ago (call it every few seconds). */
  tick(now: number): Promise<void> {
    if (this.busy) return this.busy; // the previous round is still writing
    return this.run(now - this.settleMs, now);
  }

  /** Writes every minute that has closed, settled or not (on shutdown). */
  async flush(now: number): Promise<void> {
    if (this.busy) await this.busy;
    await this.run(now, now);
  }

  private run(closedBy: number, now: number): Promise<void> {
    const pass = this.write(closedBy, now).finally(() => {
      if (this.busy === pass) this.busy = null;
    });
    this.busy = pass;
    return pass;
  }

  private async write(closedBy: number, now: number): Promise<void> {
    const newestClosed = Math.floor(closedBy / MINUTE_MS) * MINUTE_MS - MINUTE_MS;
    const oldest = Math.floor((now - CATCH_UP_LIMIT_MS) / MINUTE_MS) * MINUTE_MS;
    let from = Math.max(this.next ?? Math.floor(now / MINUTE_MS) * MINUTE_MS, oldest);
    if (from > newestClosed) return;
    let snapshot: OrderflowSnapshot | null = null;
    try {
      snapshot = this.source.snapshot(now);
    } catch (error) {
      this.options.onError?.(error);
    }
    const state = snapshot ? minuteState(snapshot, now) : null;
    const records: MinuteRecord[] = [];
    for (; from <= newestClosed; from += MINUTE_MS) {
      const bucket = this.source.flowMinute(from);
      if (!bucket) continue; // nothing was recorded in that minute
      records.push(
        encodeMinute(bucket, {
          partial: from + MINUTE_MS > this.options.gapFrom && from < this.options.gapTo,
          bigPrintUSD: this.source.bigPrintUSD,
          // The state describes the minute's close only when this run was connected then and writes it soon after.
          state: state && from + MINUTE_MS >= this.options.gapTo && now - (from + MINUTE_MS) <= STATE_MAX_AGE_MS ? state : null,
          events: snapshot ? eventsIn(snapshot.events, from) : [],
        })
      );
    }
    try {
      await this.archive.appendMany(this.symbol, records);
    } catch (error) {
      this.options.onError?.(error);
      return; // the same minutes are tried again next time (the flow keeps them for 25 h)
    }
    this.next = newestClosed + MINUTE_MS;
  }
}
