// ============================================================
// LIQUIDATION MAP — model
// An estimate of where leveraged positions would be liquidated, built
// minute by minute from the archive (the same idea as the public
// "liquidation heatmaps"; their exact models are not published):
//
//   1. Open interest of the selected venues rises → new positions opened
//      at the minute's VWAP, split long / short by the taker buy share.
//   2. Each is spread over leverage tiers; a tier's liquidation price is
//      entry × (1 − 1/L + mm) for longs and entry × (1 + 1/L − mm) for shorts.
//   3. A level is liquidated (removed) once the price trades through it.
//   4. Open interest falls → positions closed: every level shrinks by the
//      same fraction.
//
// Venues are kept apart through their share of open interest, so any set
// of venues (or all of them, "All perps") gives its own map.
// ============================================================

import { LIQ_VENUES, type LiqEvent, type LiqMinute, type LiqVenue } from "./types";

export interface LeverageTier {
  leverage: number;
  weight: number;
}

export const DEFAULT_TIERS: readonly LeverageTier[] = [
  { leverage: 10, weight: 0.3 },
  { leverage: 25, weight: 0.3 },
  { leverage: 50, weight: 0.25 },
  { leverage: 100, weight: 0.15 },
];

/** Maintenance margin rate used for every tier. */
export const DEFAULT_MAINTENANCE = 0.005;

export function longLiquidationPrice(entry: number, leverage: number, maintenance = DEFAULT_MAINTENANCE): number {
  return entry * (1 - 1 / leverage + maintenance);
}

export function shortLiquidationPrice(entry: number, leverage: number, maintenance = DEFAULT_MAINTENANCE): number {
  return entry * (1 + 1 / leverage - maintenance);
}

/**
 * Open liquidation levels on one side, in USD per price bin. Values are
 * stored divided by a running scale, so shrinking every level is O(1).
 */
class LevelSide {
  private raw = new Map<number, number>();
  private scale = 1;
  /** Highest (long) or lowest (short) bin that holds something. */
  private edge: number;

  constructor(private readonly descending: boolean) {
    this.edge = descending ? -Infinity : Infinity;
  }

  add(bin: number, usd: number): void {
    if (!(usd > 0)) return;
    this.raw.set(bin, (this.raw.get(bin) ?? 0) + usd / this.scale);
    if (this.descending ? bin > this.edge : bin < this.edge) this.edge = bin;
  }

  /** Remove every bin at or beyond `bin` toward the price (≥ for longs, ≤ for shorts); returns their USD. */
  sweepFrom(bin: number): number {
    if (this.descending ? bin > this.edge : bin < this.edge) return 0;
    let swept = 0;
    let edge = this.descending ? -Infinity : Infinity;
    for (const [b, value] of this.raw) {
      if (this.descending ? b >= bin : b <= bin) {
        swept += value;
        this.raw.delete(b);
      } else if (this.descending ? b > edge : b < edge) {
        edge = b;
      }
    }
    this.edge = edge;
    return swept * this.scale;
  }

  shrink(fraction: number): void {
    if (!(fraction > 0)) return;
    if (fraction >= 1) {
      this.clear();
      return;
    }
    this.scale *= 1 - fraction;
    if (this.scale < 1e-9) {
      for (const [b, value] of this.raw) this.raw.set(b, value * this.scale);
      this.scale = 1;
    }
  }

  clear(): void {
    this.raw.clear();
    this.scale = 1;
    this.edge = this.descending ? -Infinity : Infinity;
  }

  forEach(fn: (bin: number, usd: number) => void): void {
    for (const [b, value] of this.raw) fn(b, value * this.scale);
  }

  total(): number {
    let sum = 0;
    for (const value of this.raw.values()) sum += value;
    return sum * this.scale;
  }
}

export class LiquidationLevels {
  readonly long = new LevelSide(true);
  readonly short = new LevelSide(false);

  constructor(
    readonly binSize: number,
    private readonly tiers: readonly LeverageTier[] = DEFAULT_TIERS,
    private readonly maintenance = DEFAULT_MAINTENANCE
  ) {}

  bin(price: number): number {
    return Math.floor(price / this.binSize);
  }

  /** Levels the price reached between `low` and `high` are liquidated. */
  sweep(low: number, high: number): { long: number; short: number } {
    return { long: this.long.sweepFrom(this.bin(low)), short: this.short.sweepFrom(this.bin(high)) };
  }

  /** New positions worth `longUSD` / `shortUSD` opened at `entry`. */
  open(entry: number, longUSD: number, shortUSD: number): void {
    const weights = this.tiers.reduce((sum, tier) => sum + tier.weight, 0);
    if (!(weights > 0) || !(entry > 0)) return;
    for (const { leverage, weight } of this.tiers) {
      if (!(1 / leverage > this.maintenance)) continue; // would sit at or past the entry
      const share = weight / weights;
      this.long.add(this.bin(longLiquidationPrice(entry, leverage, this.maintenance)), longUSD * share);
      this.short.add(this.bin(shortLiquidationPrice(entry, leverage, this.maintenance)), shortUSD * share);
    }
  }

  /** Positions closed: every level shrinks by `fraction` (0..1). */
  close(fraction: number): void {
    this.long.shrink(fraction);
    this.short.shrink(fraction);
  }
}

export interface LiqMapOptions {
  /** Venues whose open interest counts; all ten = All perps. */
  venues: readonly LiqVenue[];
  /** Price step of the levels, USD. */
  binSize: number;
  tiers?: readonly LeverageTier[];
  maintenance?: number;
  /** Individual liquidations; minutes marked `listed` use them, the others their per-minute totals. */
  events?: readonly LiqEvent[];
  /**
   * Open interest is compared over steps of this many minutes. Minute to
   * minute it goes up and down by more than the whole open interest in a
   * week (positions opened and closed again); over a step that churn nets out.
   */
  oiStepMinutes?: number;
}

export const DEFAULT_OI_STEP_MINUTES = 15;

export interface LiqMapView {
  /** First column's start, ms. */
  from: number;
  /** Column length, ms. */
  columnMs: number;
  cols: number;
  /** Price range kept in the grid. */
  priceLo: number;
  priceHi: number;
}

export interface LiqCandle {
  o: number;
  h: number;
  l: number;
  c: number;
}

export interface LiqMapGrid {
  t0: number;
  columnMs: number;
  cols: number;
  /** Row r holds price bin binLo + r, i.e. [(binLo + r) · binSize, (binLo + r + 1) · binSize). */
  binSize: number;
  binLo: number;
  rows: number;
  /** USD still open at the end of each column: index col · rows + row. */
  long: Float32Array;
  short: Float32Array;
  /** Price per column; NaN fields where the column has no minute. */
  candles: LiqCandle[];
  /** Liquidations the feeds reported for the selected venues, USD per column. */
  realizedLong: Float64Array;
  realizedShort: Float64Array;
  /** Model levels the price reached (estimated liquidations), USD per column. */
  sweptLong: Float64Array;
  sweptShort: Float64Array;
  /** Last column that has data (−1 when none). */
  lastCol: number;
  /** Levels open after the last minute, bin → USD. */
  openLong: Map<number, number>;
  openShort: Map<number, number>;
  lastPrice: number;
  lastT: number;
  /** Minutes whose venue split was carried over from an earlier minute. */
  approxMinutes: number;
  /** Reported liquidations of the selected venues inside the view (individual events only). */
  events: LiqEvent[];
}

/** Share of open interest held by the selected venues (1 for all of them). */
function selectedShare(share: number[] | null, mask: boolean[], all: boolean): number | null {
  if (all) return 1;
  if (!share) return null;
  let sum = 0;
  for (let i = 0; i < mask.length; i++) if (mask[i]) sum += share[i] ?? 0;
  return sum;
}

export function buildLiqMap(minutes: readonly LiqMinute[], options: LiqMapOptions, view: LiqMapView): LiqMapGrid {
  const mask = LIQ_VENUES.map((v) => options.venues.includes(v));
  const all = mask.every(Boolean);
  const levels = new LiquidationLevels(options.binSize, options.tiers ?? DEFAULT_TIERS, options.maintenance ?? DEFAULT_MAINTENANCE);
  const binLo = Math.floor(view.priceLo / options.binSize);
  const rows = Math.max(1, Math.ceil(view.priceHi / options.binSize) - binLo);
  const cols = Math.max(0, view.cols);
  const grid: LiqMapGrid = {
    t0: view.from,
    columnMs: view.columnMs,
    cols,
    binSize: options.binSize,
    binLo,
    rows,
    long: new Float32Array(cols * rows),
    short: new Float32Array(cols * rows),
    candles: Array.from({ length: cols }, () => ({ o: NaN, h: NaN, l: NaN, c: NaN })),
    realizedLong: new Float64Array(cols),
    realizedShort: new Float64Array(cols),
    sweptLong: new Float64Array(cols),
    sweptShort: new Float64Array(cols),
    lastCol: -1,
    openLong: new Map(),
    openShort: new Map(),
    lastPrice: NaN,
    lastT: NaN,
    approxMinutes: 0,
    events: [],
  };

  // Individual liquidations by minute, for the selected venues.
  const eventsByMinute = new Map<number, LiqEvent[]>();
  for (const e of options.events ?? []) {
    if (!mask[LIQ_VENUES.indexOf(e.venue)]) continue;
    const minute = Math.floor(e.t / 60_000) * 60_000;
    const list = eventsByMinute.get(minute);
    if (list) list.push(e);
    else eventsByMinute.set(minute, [e]);
    if (e.t >= view.from && e.t < view.from + cols * view.columnMs) grid.events.push(e);
  }

  const snapshot = (col: number) => {
    const base = col * rows;
    levels.long.forEach((bin, usd) => {
      const row = bin - binLo;
      if (row >= 0 && row < rows) grid.long[base + row] = usd;
    });
    levels.short.forEach((bin, usd) => {
      const row = bin - binLo;
      if (row >= 0 && row < rows) grid.short[base + row] = usd;
    });
  };
  // Columns without minutes (gaps) keep the levels of the column before.
  const copyColumn = (from: number, to: number) => {
    grid.long.copyWithin(to * rows, from * rows, (from + 1) * rows);
    grid.short.copyWithin(to * rows, from * rows, (from + 1) * rows);
  };

  let share: number[] | null = null;
  let col = -1; // column of the minute being processed
  const sorted = [...minutes].sort((a, b) => a.t - b.t);

  // Open interest step: positions opened (or closed) over the step, entered
  // at the step's VWAP and split by its taker share.
  const stepMs = Math.max(1, options.oiStepMinutes ?? DEFAULT_OI_STEP_MINUTES) * 60_000;
  let stepKey = NaN;
  let baseOi: number | null = null; // at the end of the previous step
  let lastOi: number | null = null; // latest in this step
  let volume = 0;
  let pxVolume = 0;
  let buyVolume = 0;
  let lastClose = NaN;
  const settle = () => {
    if (baseOi != null && lastOi != null) {
      const change = lastOi - baseOi;
      const entry = volume > 0 ? pxVolume / volume : lastClose;
      const buyShare = volume > 0 ? buyVolume / volume : 0.5;
      if (change > 0 && entry > 0) {
        const usd = change * entry;
        levels.open(entry, usd * buyShare, usd * (1 - buyShare));
      } else if (change < 0 && baseOi > 0) {
        levels.close(Math.min(1, -change / baseOi));
      }
    }
    if (lastOi != null) baseOi = lastOi;
    volume = pxVolume = buyVolume = 0;
  };

  for (const m of sorted) {
    const key = Math.floor(m.t / stepMs);
    if (key !== stepKey) {
      if (!Number.isNaN(stepKey)) settle();
      stepKey = key;
    }
    const c = Math.floor((m.t - view.from) / view.columnMs);
    if (c >= cols) break;
    if (c !== col) {
      if (col >= 0) {
        snapshot(col);
        for (let k = col + 1; k < c; k++) copyColumn(col, k);
      } else if (c > 0) {
        // Columns before the first minute in view take the levels as they stood.
        for (let k = 0; k < c; k++) snapshot(k);
      }
      col = c >= 0 ? c : -1;
    }

    // 1. Levels this minute's range reached are liquidated.
    const swept = levels.sweep(m.l, m.h);
    if (c >= 0) {
      grid.sweptLong[c] += swept.long;
      grid.sweptShort[c] += swept.short;
    }

    // 2. Open interest of the selected venues, BTC; settled once per step.
    if (m.oiShare) share = m.oiShare;
    else grid.approxMinutes++;
    const part = selectedShare(share, mask, all);
    const oi = m.oiUSD != null && part != null && m.c > 0 ? (m.oiUSD * part) / m.c : null;
    if (oi != null) {
      if (baseOi == null) baseOi = oi;
      lastOi = oi;
    }
    const weight = m.volumeUSD > 0 ? m.volumeUSD : 0;
    volume += weight;
    pxVolume += weight * m.vwap;
    buyVolume += weight * m.buyShare;
    lastClose = m.c;

    // 3. What the column shows: price and reported liquidations.
    if (c >= 0) {
      const candle = grid.candles[c];
      if (Number.isNaN(candle.o)) {
        candle.o = m.o;
        candle.h = m.h;
        candle.l = m.l;
      } else {
        candle.h = Math.max(candle.h, m.h);
        candle.l = Math.min(candle.l, m.l);
      }
      candle.c = m.c;
      if (m.listed) {
        for (const e of eventsByMinute.get(m.t) ?? []) {
          if (e.side === "long") grid.realizedLong[c] += e.usd;
          else grid.realizedShort[c] += e.usd;
        }
      } else {
        const total = m.liqLongUSD + m.liqShortUSD;
        let mine = total;
        if (!all) {
          mine = 0;
          if (m.liqByVenue) for (let i = 0; i < mask.length; i++) if (mask[i]) mine += m.liqByVenue[i] ?? 0;
        }
        if (total > 0 && mine > 0) {
          grid.realizedLong[c] += (mine * m.liqLongUSD) / total;
          grid.realizedShort[c] += (mine * m.liqShortUSD) / total;
        }
      }
      grid.lastCol = c;
    }
    grid.lastPrice = m.c;
    grid.lastT = m.t;
  }
  // The step in progress counts as it stands, so the latest column is current.
  settle();
  if (col >= 0) snapshot(col);

  levels.long.forEach((bin, usd) => grid.openLong.set(bin, usd));
  levels.short.forEach((bin, usd) => grid.openShort.set(bin, usd));
  return grid;
}

/** Column length for a time range: at most about 400 columns (24 h → 5 min, 7 d → 30 min). */
export function columnMsFor(rangeMs: number): number {
  const steps = [60_000, 120_000, 300_000, 600_000, 900_000, 1_800_000, 3_600_000];
  const target = rangeMs / 400;
  return steps.find((step) => step >= target) ?? steps[steps.length - 1];
}

/** Price step of the model's levels: about 0.02% of the price, on a 1-2-2.5-5 scale. */
export function binSizeFor(price: number): number {
  const raw = Math.max(price * 0.0002, 1e-8);
  const magnitude = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].find((s) => s * magnitude >= raw) ?? 10;
  return step * magnitude;
}
