// ============================================================
// MICROSTRUCTURE DETECTORS
// Absorption: heavy aggressive volume at one price that fails to move
// price through it. Iceberg: a displayed level that keeps refilling after
// more than its displayed size has traded against it.
// Both are heuristics and are labelled as such in the UI.
// ============================================================

import type { NormalizedOrderBook, NormalizedTrade, Venue } from "@/lib/types/market";

export type MicroKind = "absorption" | "iceberg";

export interface MicroEvent {
  id: string;
  kind: MicroKind;
  /** The resting side that held: "bid" = buyers absorbed selling (support). */
  side: "bid" | "ask";
  price: number;
  time: number; // when the pattern was confirmed
  start: number; // when it began
  volume: number; // aggressive volume traded into the level (base units)
  notional: number;
  venue?: Venue; // the venue the pattern was seen on
  /** Absorption: zone volume ÷ the venue's average window volume. Iceberg: traded ÷ displayed size. */
  ratio: number;
  /** Absorption: the price zone that held, when wider than one tick. */
  zone?: { low: number; high: number };
}

let nextId = 0;
const id = (kind: MicroKind) => `${kind}-${++nextId}`;

// ─── Absorption ─────────────────────────────────────────────────
// Each venue is watched on its own: a resting order sits on one book, and
// mixing venues mixes their prices (USD-quoted Deribit and Kraken trade some
// $60–75 below the USDT venues when markets are stressed, which alone breaks
// "price held"). The price zone that has to hold widens with the venue's
// recent 10-second ranges, so the test means the same thing in a calm market
// (one tick) and in a fast one, where a single tick rarely takes a whole
// window's volume.
export interface AbsorptionOptions {
  windowMs: number;
  /** Zone volume must reach this multiple of the venue's average window volume. */
  minRatio: number;
  /** ...and this share of the window's volume on that aggressor side. */
  minShare: number;
  /** Price may trade at most this many zones through the level. */
  slackTicks: number;
  /** Average window volume needs this many prior windows (per venue). */
  warmupWindows: number;
  /** At least this many aggressive prints into the zone: one big print is not absorption. */
  minPrints: number;
  /** A zone spans the median range of the venue's recent windows divided by this, at least one tick. */
  zoneDivisor: number;
  /** ...and at most this many ticks. */
  maxZoneTicks: number;
  /**
   * Zone volume must also reach this share of the whole market's average
   * window (all venues together), so a thin venue's own "absorption" of a
   * few coins does not count. No effect when one venue is shown.
   */
  minMarketShare: number;
}

export const DEFAULT_ABSORPTION: AbsorptionOptions = {
  windowMs: 10_000,
  minRatio: 1,
  minShare: 0.5,
  slackTicks: 1,
  warmupWindows: 6,
  minPrints: 3,
  zoneDivisor: 4,
  maxZoneTicks: 20,
  minMarketShare: 0.1,
};

/** Recent windows kept per venue for the average volume and the typical range. */
const HISTORY_WINDOWS = 30;

interface Window {
  start: number;
  buy: Map<number, number>; // tick index -> aggressive buy volume
  sell: Map<number, number>;
  buyPrints: Map<number, number>; // tick index -> number of aggressive buy prints
  sellPrints: Map<number, number>;
  buyTotal: number;
  sellTotal: number;
  high: number; // tick index
  low: number;
  close: number;
}

interface VenueState {
  window: Window | null;
  totals: number[];
  ranges: number[];
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

export class AbsorptionDetector {
  private venues = new Map<Venue, VenueState>();
  /** All venues' volume per window, for minMarketShare. */
  private market = { start: -Infinity, total: 0, totals: [] as number[] };

  constructor(private tick: number, private readonly options: AbsorptionOptions = DEFAULT_ABSORPTION) {}

  setTick(tick: number): void {
    if (tick === this.tick) return;
    this.tick = tick;
    this.venues.clear();
    this.market = { start: -Infinity, total: 0, totals: [] };
  }

  private marketAverage(): number {
    const totals = this.market.totals;
    return totals.length >= this.options.warmupWindows ? totals.reduce((a, b) => a + b, 0) / totals.length : 0;
  }

  /** Zone width in ticks for a venue, from the ranges of its recent windows. */
  private zoneTicks(state: VenueState): number {
    if (state.ranges.length < this.options.warmupWindows) return 1;
    const ticks = Math.round(median(state.ranges) / this.options.zoneDivisor);
    return Math.min(this.options.maxZoneTicks, Math.max(1, ticks));
  }

  /** Feed one trade; returns any absorption confirmed by a window that just closed on its venue. */
  onTrade(trade: NormalizedTrade): MicroEvent[] {
    if (!(this.tick > 0)) return [];
    let state = this.venues.get(trade.venue);
    if (!state) {
      state = { window: null, totals: [], ranges: [] };
      this.venues.set(trade.venue, state);
    }
    const start = Math.floor(trade.timestamp / this.options.windowMs) * this.options.windowMs;
    if (start > this.market.start) {
      if (this.market.start > -Infinity) {
        this.market.totals.push(this.market.total);
        if (this.market.totals.length > HISTORY_WINDOWS) this.market.totals.shift();
      }
      this.market.start = start;
      this.market.total = 0;
    }
    this.market.total += trade.quantity;
    let events: MicroEvent[] = [];
    if (state.window && start > state.window.start) {
      events = this.close(trade.venue, state, state.window);
      state.window = null;
    }
    // A late print folds into the venue's open window.
    if (!state.window) {
      state.window = { start, buy: new Map(), sell: new Map(), buyPrints: new Map(), sellPrints: new Map(), buyTotal: 0, sellTotal: 0, high: -Infinity, low: Infinity, close: 0 };
    }
    const w = state.window;
    const index = Math.round(trade.price / this.tick);
    const buy = trade.side === "buy";
    const side = buy ? w.buy : w.sell;
    const prints = buy ? w.buyPrints : w.sellPrints;
    side.set(index, (side.get(index) ?? 0) + trade.quantity);
    prints.set(index, (prints.get(index) ?? 0) + 1);
    if (buy) w.buyTotal += trade.quantity;
    else w.sellTotal += trade.quantity;
    w.high = Math.max(w.high, index);
    w.low = Math.min(w.low, index);
    w.close = index;
    return events;
  }

  /**
   * The run of traded ticks no wider than `zone` with the most volume on one
   * side: its lowest and highest traded tick, volume, prints and busiest tick.
   */
  private static bestZone(volumes: Map<number, number>, prints: Map<number, number>, zone: number) {
    const ticks = [...volumes.keys()].sort((a, b) => a - b);
    let best: { low: number; high: number; volume: number; prints: number; peak: number } | null = null;
    let lo = 0;
    let volume = 0;
    let count = 0;
    // Every run of ticks [ticks[lo], ticks[hi]] no wider than the zone, as a sliding window.
    for (let hi = 0; hi < ticks.length; hi++) {
      volume += volumes.get(ticks[hi]) ?? 0;
      count += prints.get(ticks[hi]) ?? 0;
      while (ticks[hi] - ticks[lo] >= zone) {
        volume -= volumes.get(ticks[lo]) ?? 0;
        count -= prints.get(ticks[lo]) ?? 0;
        lo++;
      }
      if (!best || volume > best.volume) {
        let peak = ticks[lo];
        for (let k = lo; k <= hi; k++) if ((volumes.get(ticks[k]) ?? 0) > (volumes.get(peak) ?? 0)) peak = ticks[k];
        best = { low: ticks[lo], high: ticks[hi], volume, prints: count, peak };
      }
    }
    return best;
  }

  private close(venue: Venue, state: VenueState, w: Window): MicroEvent[] {
    const total = w.buyTotal + w.sellTotal;
    const ready = state.totals.length >= this.options.warmupWindows;
    const average = ready ? state.totals.reduce((a, b) => a + b, 0) / state.totals.length : 0;
    const zone = this.zoneTicks(state);
    state.totals.push(total);
    state.ranges.push(w.high - w.low);
    if (state.totals.length > HISTORY_WINDOWS) state.totals.shift();
    if (state.ranges.length > HISTORY_WINDOWS) state.ranges.shift();
    if (!ready || average <= 0) return [];

    const out: MicroEvent[] = [];
    const { minRatio, minShare, minPrints } = this.options;
    const floor = Math.max(average * minRatio, this.options.minMarketShare * this.marketAverage());
    const slack = this.options.slackTicks * zone;
    const end = w.start + this.options.windowMs;
    const event = (side: "bid" | "ask", low: number, high: number, volume: number, peak: number): MicroEvent => {
      const price = peak * this.tick;
      return {
        id: id("absorption"),
        kind: "absorption",
        side,
        price,
        time: end,
        start: w.start,
        volume,
        notional: volume * price,
        venue,
        ratio: volume / average,
        ...(high > low ? { zone: { low: low * this.tick, high: high * this.tick } } : {}),
      };
    };
    // Sellers hitting one bid zone while price holds at or above its lowest print.
    const bid = AbsorptionDetector.bestZone(w.sell, w.sellPrints, zone);
    if (bid && bid.volume >= floor && bid.volume >= w.sellTotal * minShare && bid.prints >= minPrints) {
      if (w.low >= bid.low - slack && w.close >= bid.low) out.push(event("bid", bid.low, bid.high, bid.volume, bid.peak));
    }
    // Buyers lifting one offer zone while price holds at or below its highest print.
    const ask = AbsorptionDetector.bestZone(w.buy, w.buyPrints, zone);
    if (ask && ask.volume >= floor && ask.volume >= w.buyTotal * minShare && ask.prints >= minPrints) {
      if (w.high <= ask.high + slack && w.close <= ask.high) out.push(event("ask", ask.low, ask.high, ask.volume, ask.peak));
    }
    return out;
  }
}

// ─── Iceberg ────────────────────────────────────────────────────
export interface IcebergOptions {
  /** Traded volume must exceed the displayed size by this multiple. */
  minTradedRatio: number;
  /** The level must still show at least this share of its first displayed size. */
  minRefillShare: number;
  /** Confirm after this long without a new print at the level. */
  idleMs: number;
  /** Drop a candidate older than this. */
  maxAgeMs: number;
}

export const DEFAULT_ICEBERG: IcebergOptions = {
  minTradedRatio: 1.5,
  minRefillShare: 0.5,
  idleMs: 3_000,
  maxAgeMs: 30_000,
};

interface Candidate {
  venue: Venue;
  side: "bid" | "ask";
  price: number;
  displayed: number; // size shown when first hit
  shown: number; // latest displayed size
  traded: number;
  refills: number;
  first: number;
  last: number;
}

function sizeAt(levels: NormalizedOrderBook["bids"], price: number): number {
  for (const level of levels) if (level.price === price) return level.size;
  return 0;
}

export class IcebergDetector {
  private candidates = new Map<string, Candidate>();

  constructor(private readonly options: IcebergOptions = DEFAULT_ICEBERG) {}

  reset(): void {
    this.candidates.clear();
  }

  /** A print against a venue's book. `book` is that venue's latest book. */
  onTrade(trade: NormalizedTrade, book: NormalizedOrderBook | undefined): void {
    if (!book) return;
    // An aggressive sell hits the bid; an aggressive buy lifts the offer.
    const side = trade.side === "sell" ? "bid" : "ask";
    const key = `${trade.venue}:${side}:${trade.price}`;
    let c = this.candidates.get(key);
    if (!c) {
      const displayed = sizeAt(side === "bid" ? book.bids : book.asks, trade.price);
      if (!(displayed > 0)) return; // not a visible level on this venue's book
      c = { venue: trade.venue, side, price: trade.price, displayed, shown: displayed, traded: 0, refills: 0, first: trade.timestamp, last: trade.timestamp };
      this.candidates.set(key, c);
    }
    c.traded += trade.quantity;
    c.last = trade.timestamp;
  }

  /** Track how the hit levels' displayed size evolves. */
  onBook(book: NormalizedOrderBook): void {
    for (const c of this.candidates.values()) {
      if (c.venue !== book.venue) continue;
      const size = sizeAt(c.side === "bid" ? book.bids : book.asks, c.price);
      if (size > c.shown) c.refills++;
      c.shown = size;
    }
  }

  /** Confirm or drop candidates. `minVolume` filters out small prints (e.g. 10× the average print). */
  evaluate(now: number, minVolume: number): MicroEvent[] {
    const out: MicroEvent[] = [];
    const { minTradedRatio, minRefillShare, idleMs, maxAgeMs } = this.options;
    for (const [key, c] of this.candidates) {
      const idle = now - c.last >= idleMs;
      if (!idle && now - c.first < maxAgeMs) continue;
      this.candidates.delete(key);
      if (c.traded < minVolume) continue;
      if (c.traded < c.displayed * minTradedRatio) continue;
      if (c.shown < c.displayed * minRefillShare || c.refills === 0) continue;
      out.push({
        id: id("iceberg"),
        kind: "iceberg",
        side: c.side,
        price: c.price,
        time: c.last,
        start: c.first,
        volume: c.traded,
        notional: c.traded * c.price,
        venue: c.venue,
        ratio: c.traded / c.displayed,
      });
    }
    return out;
  }
}
