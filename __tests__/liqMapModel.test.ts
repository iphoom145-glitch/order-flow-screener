// ============================================================
// Liquidation map model: levels from open-interest changes, removed when
// the price trades through them, shrunk when open interest falls; any set
// of venues through their share of open interest.
// ============================================================

import {
  binSizeFor,
  buildLiqMap,
  columnMsFor,
  LiquidationLevels,
  longLiquidationPrice,
  shortLiquidationPrice,
} from "@/lib/liqmap/model";
import { LIQ_VENUES, type LiqMinute } from "@/lib/liqmap/types";

const T0 = Date.UTC(2026, 10, 30, 0, 0);
const MIN = 60_000;
const share = (pairs: Record<string, number>) => LIQ_VENUES.map((v) => pairs[v] ?? 0);

function minute(i: number, price: number, oiUSD: number | null, extra: Partial<LiqMinute> = {}): LiqMinute {
  return {
    t: T0 + i * MIN,
    o: price,
    h: price,
    l: price,
    c: price,
    vwap: price,
    volumeUSD: 1_000_000,
    buyShare: 0.5,
    oiUSD,
    oiShare: share({ binance: 0.5, bybit: 0.5 }),
    liqLongUSD: 0,
    liqShortUSD: 0,
    liqByVenue: null,
    listed: false,
    ...extra,
  };
}

describe("liquidation prices", () => {
  test("sit 1/leverage from the entry, less the maintenance margin", () => {
    expect(longLiquidationPrice(60_000, 10, 0.005)).toBeCloseTo(54_300);
    expect(shortLiquidationPrice(60_000, 10, 0.005)).toBeCloseTo(65_700);
    expect(longLiquidationPrice(60_000, 100, 0.005)).toBeCloseTo(59_700);
    expect(shortLiquidationPrice(60_000, 100, 0.005)).toBeCloseTo(60_300);
  });
});

describe("LiquidationLevels", () => {
  test("open, shrink and sweep", () => {
    const levels = new LiquidationLevels(10, [{ leverage: 10, weight: 1 }], 0.005);
    levels.open(60_000, 1_000_000, 500_000);
    const long = new Map<number, number>();
    const short = new Map<number, number>();
    levels.long.forEach((b, usd) => long.set(b, usd));
    levels.short.forEach((b, usd) => short.set(b, usd));
    expect([...long]).toEqual([[5430, 1_000_000]]);
    expect([...short]).toEqual([[6570, 500_000]]);

    levels.close(0.5);
    expect(levels.long.total()).toBeCloseTo(500_000);
    expect(levels.short.total()).toBeCloseTo(250_000);

    // The price dips into the long level's bin: those longs are liquidated.
    expect(levels.sweep(54_305, 60_000)).toEqual({ long: 500_000, short: 0 });
    expect(levels.long.total()).toBe(0);
    // A rally to 66,000 takes the shorts at 65,700.
    expect(levels.sweep(50_000, 66_000).short).toBeCloseTo(250_000);
  });

  test("skips tiers whose liquidation would sit at the entry", () => {
    const levels = new LiquidationLevels(10, [{ leverage: 500, weight: 1 }], 0.005);
    levels.open(60_000, 1_000, 1_000);
    expect(levels.long.total()).toBe(0);
  });
});

describe("buildLiqMap", () => {
  const tiers = [{ leverage: 10, weight: 1 }];
  const view = { from: T0, columnMs: MIN, cols: 4, priceLo: 50_000, priceHi: 70_000 };

  test("rising open interest adds levels; the price reaching them liquidates them", () => {
    const minutes = [
      minute(0, 60_000, 600e6),
      // +100 BTC of open interest, 75% taker buys: $4.5M of longs, $1.5M of shorts.
      minute(1, 60_000, 606e6, { buyShare: 0.75 }),
      minute(2, 60_000, 606e6 * (59_000 / 60_000), { o: 60_000, h: 60_000, l: 54_000, c: 59_000, vwap: 58_000 }),
    ];
    const grid = buildLiqMap(minutes, { venues: LIQ_VENUES, binSize: 10, tiers, oiStepMinutes: 1 }, view);
    const at = (side: Float32Array, col: number, price: number) => side[col * grid.rows + Math.floor(price / 10) - grid.binLo];
    expect(at(grid.long, 1, 54_300)).toBeCloseTo(4_500_000, -1);
    expect(at(grid.short, 1, 65_700)).toBeCloseTo(1_500_000, -1);
    expect(grid.sweptLong[2]).toBeCloseTo(4_500_000, -1);
    expect(at(grid.long, 2, 54_300)).toBe(0);
    expect(at(grid.short, 2, 65_700)).toBeCloseTo(1_500_000, -1);
    expect(grid.candles[2]).toEqual({ o: 60_000, h: 60_000, l: 54_000, c: 59_000 });
    expect(grid.lastCol).toBe(2);
    expect([...grid.openShort.values()][0]).toBeCloseTo(1_500_000, -1);
  });

  test("falling open interest shrinks every level by the same fraction", () => {
    const minutes = [minute(0, 60_000, 600e6), minute(1, 60_000, 606e6), minute(2, 60_000, 600e6)];
    const grid = buildLiqMap(minutes, { venues: LIQ_VENUES, binSize: 10, tiers, oiStepMinutes: 1 }, view);
    const total = (col: number) => grid.long.subarray(col * grid.rows, (col + 1) * grid.rows).reduce((a, b) => a + b, 0);
    expect(total(1)).toBeCloseTo(3_000_000, -1);
    // 6M of 606M closed: levels keep 600/606 of their size.
    expect(total(2)).toBeCloseTo(3_000_000 * (600 / 606), -1);
  });

  test("venues add up to All perps", () => {
    const minutes = [
      minute(0, 60_000, 600e6),
      minute(1, 60_200, 610e6, { vwap: 60_100, buyShare: 0.6 }),
      minute(2, 59_900, 604e6),
      minute(3, 60_050, 612e6, { vwap: 60_000, buyShare: 0.4 }),
    ];
    const build = (venues: readonly (typeof LIQ_VENUES)[number][]) => buildLiqMap(minutes, { venues, binSize: 10, tiers, oiStepMinutes: 1 }, view);
    const all = build(LIQ_VENUES);
    const binance = build(["binance"]);
    const bybit = build(["bybit"]);
    for (let i = 0; i < all.long.length; i++) {
      expect(all.long[i]).toBeCloseTo(binance.long[i] + bybit.long[i], -1);
      expect(all.short[i]).toBeCloseTo(binance.short[i] + bybit.short[i], -1);
    }
    // A venue with no open interest has no levels.
    expect(build(["kraken"]).long.every((v) => v === 0)).toBe(true);
  });

  test("a minute without a venue split carries the last one over", () => {
    const minutes = [minute(0, 60_000, 600e6), minute(1, 60_000, 606e6, { oiShare: null })];
    const grid = buildLiqMap(minutes, { venues: ["binance"], binSize: 10, tiers, oiStepMinutes: 1 }, view);
    expect(grid.approxMinutes).toBe(1);
    expect(grid.long.reduce((a, b) => a + b, 0)).toBeCloseTo(1_500_000, -1);
  });

  test("reported liquidations: split by venue from the minute totals, or exact from events", () => {
    const liqByVenue = share({ binance: 300, bybit: 100 });
    const minutes = [minute(0, 60_000, 600e6, { liqLongUSD: 300, liqShortUSD: 100, liqByVenue })];
    const binance = buildLiqMap(minutes, { venues: ["binance"], binSize: 10, tiers, oiStepMinutes: 1 }, view);
    expect(binance.realizedLong[0]).toBeCloseTo(225);
    expect(binance.realizedShort[0]).toBeCloseTo(75);

    const events = [
      { t: T0 + 5_000, venue: "binance" as const, side: "short" as const, price: 60_010, usd: 300 },
      { t: T0 + 9_000, venue: "bybit" as const, side: "long" as const, price: 59_990, usd: 100 },
    ];
    const listed = [{ ...minutes[0], listed: true }];
    const exact = buildLiqMap(listed, { venues: ["binance"], binSize: 10, tiers, events, oiStepMinutes: 1 }, view);
    expect(exact.realizedShort[0]).toBe(300);
    expect(exact.realizedLong[0]).toBe(0);
    expect(exact.events).toHaveLength(1);
  });

  test("columns without minutes keep the levels of the column before", () => {
    const minutes = [minute(0, 60_000, 600e6), minute(1, 60_000, 606e6), minute(3, 60_000, 606e6)];
    const grid = buildLiqMap(minutes, { venues: LIQ_VENUES, binSize: 10, tiers, oiStepMinutes: 1 }, view);
    const col = (c: number) => Array.from(grid.long.subarray(c * grid.rows, (c + 1) * grid.rows));
    expect(col(2)).toEqual(col(1));
    expect(Number.isNaN(grid.candles[2].o)).toBe(true);
  });

  test("open interest that comes and goes within a step adds nothing", () => {
    // +100 BTC at 00:01, gone again at 00:02, all inside one 15-minute step.
    const minutes = [minute(0, 60_000, 600e6), minute(1, 60_000, 606e6), minute(2, 60_000, 600e6)];
    const stepped = buildLiqMap(minutes, { venues: LIQ_VENUES, binSize: 10, tiers }, view);
    expect(stepped.openLong.size + stepped.openShort.size).toBe(0);
    const perMinute = buildLiqMap(minutes, { venues: LIQ_VENUES, binSize: 10, tiers, oiStepMinutes: 1 }, view);
    expect(perMinute.openLong.size).toBe(1);
  });

  test("a step enters at its volume-weighted price, split by its taker share", () => {
    const minutes = [
      minute(0, 60_000, 600e6, { vwap: 60_000, volumeUSD: 1e6, buyShare: 1 }),
      minute(1, 61_000, 606e6 * (61_000 / 60_000), { vwap: 61_000, volumeUSD: 3e6, buyShare: 0 }),
    ];
    const grid = buildLiqMap(minutes, { venues: LIQ_VENUES, binSize: 10, tiers }, view);
    const entry = (60_000 * 1 + 61_000 * 3) / 4;
    expect([...grid.openLong.keys()]).toEqual([Math.floor(longLiquidationPrice(entry, 10) / 10)]);
    // 100 BTC at the step VWAP, a quarter of the volume bought: longs get 25%.
    expect([...grid.openLong.values()][0]).toBeCloseTo(100 * entry * 0.25, -1);
    expect([...grid.openShort.values()][0]).toBeCloseTo(100 * entry * 0.75, -1);
  });
});

describe("scales", () => {
  test("columns and price steps", () => {
    expect(columnMsFor(12 * 3_600_000)).toBe(120_000);
    expect(columnMsFor(24 * 3_600_000)).toBe(300_000);
    expect(columnMsFor(3 * 86_400_000)).toBe(900_000);
    expect(columnMsFor(7 * 86_400_000)).toBe(1_800_000);
    expect(binSizeFor(60_000)).toBe(20);
    expect(binSizeFor(3_000)).toBe(1);
    expect(binSizeFor(150)).toBeCloseTo(0.05, 10);
  });
});
