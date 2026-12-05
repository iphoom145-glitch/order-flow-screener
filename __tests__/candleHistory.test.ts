/**
 * @jest-environment node
 */
// ============================================================
// Chart history: the stored form of finished candles, other timeframes
// built from minutes, the day files with their rolling window, and the
// recorder that writes each minute once it settles.
// ============================================================

import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { applyTradeToCandle, createEmptyCandle, getCandleOpenTime } from "@/lib/engine/orderFlowEngine";
import {
  buildCandles,
  decodeCandle,
  encodeCandle,
  mergeEarlierPart,
  streamName,
  venueSetKey,
  watchFinishedCandles,
  type CandleRecord,
} from "@/lib/history/candleHistory";
import { CandleArchive, CandleRecorder, DAY_MS, readMinutes, retentionDays } from "@/lib/history/candleArchive";
import { createTerminalStore } from "@/lib/store/terminalStore";
import type { FootprintCandle, NormalizedTrade, Timeframe, Venue } from "@/lib/types/market";

const M = 60_000;
const T0 = Date.UTC(2026, 10, 23, 8, 0, 0); // a 4h boundary
const TICK = 10;
const VENUES: Venue[] = ["binance-futures", "bybit-futures", "okx-futures"];

/** Deterministic prints, `perMinute` in each of `minutes` minutes from T0. */
function prints(minutes: number, perMinute = 40): NormalizedTrade[] {
  let seed = 7;
  const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const out: NormalizedTrade[] = [];
  let price = 61_000;
  for (let m = 0; m < minutes; m++) {
    for (let i = 0; i < perMinute; i++) {
      price += (random() - 0.5) * 30;
      const quantity = Math.round(random() * 2000) / 1000 + 0.001;
      const venue = VENUES[Math.floor(random() * VENUES.length)];
      const timestamp = T0 + m * M + Math.floor((i / perMinute) * M);
      const rounded = Math.round(price * 10) / 10;
      out.push({ id: `${m}-${i}`, venue, symbol: "BTCUSDT", timestamp, localTimestamp: timestamp, price: rounded, quantity, quoteVolume: rounded * quantity, side: random() < 0.5 ? "buy" : "sell", marketType: "perpetual" });
    }
  }
  return out;
}

/** Candles of `timeframe` built straight from the prints, as the live engine does. */
function build(list: NormalizedTrade[], timeframe: Timeframe): FootprintCandle[] {
  const candles = new Map<number, FootprintCandle>();
  for (const trade of list) {
    const openTime = getCandleOpenTime(trade.timestamp, timeframe);
    candles.set(openTime, applyTradeToCandle(candles.get(openTime) ?? createEmptyCandle(openTime, timeframe), trade, TICK, 3));
  }
  return [...candles.values()];
}

const roundTrip = (record: CandleRecord): CandleRecord => JSON.parse(JSON.stringify(record)) as CandleRecord;

function expectSameCandle(actual: FootprintCandle, expected: FootprintCandle) {
  expect(actual.openTime).toBe(expected.openTime);
  expect([actual.open, actual.high, actual.low, actual.close]).toEqual([expected.open, expected.high, expected.low, expected.close]);
  expect(actual.volume).toBeCloseTo(expected.volume, 6);
  expect(actual.delta).toBeCloseTo(expected.delta, 6);
  expect(actual.tradeCount).toBe(expected.tradeCount);
  expect(actual.sortedPrices).toEqual(expected.sortedPrices);
  expect(actual.maxVolumeAtLevel).toBeCloseTo(expected.maxVolumeAtLevel, 6);
  for (const venue of Object.keys(expected.venueVolumes) as Venue[]) {
    expect(actual.venueVolumes[venue]).toBeCloseTo(expected.venueVolumes[venue]!, 6);
  }
  for (const price of expected.sortedPrices) {
    const a = actual.levels.get(price)!;
    const e = expected.levels.get(price)!;
    expect(a.bidVolume).toBeCloseTo(e.bidVolume, 6);
    expect(a.askVolume).toBeCloseTo(e.askVolume, 6);
    expect(a.totalVolume).toBeCloseTo(e.totalVolume, 6);
    expect(a.delta).toBeCloseTo(e.delta, 6);
    expect([a.tradeCount, a.buyTrades, a.sellTrades]).toEqual([e.tradeCount, e.buyTrades, e.sellTrades]);
    expect(a.maxTradeSize).toBeCloseTo(e.maxTradeSize, 6);
    expect(a.imbalance).toBe(e.imbalance);
  }
}

describe("stored form", () => {
  test("a minute comes back the same after encode, JSON and decode", () => {
    for (const minute of build(prints(3), "1m")) expectSameCandle(decodeCandle(roundTrip(encodeCandle(minute)), "1m", 3), minute);
  });

  test("candles of every timeframe built from the minutes equal candles built from the prints", () => {
    const list = prints(300, 12); // five hours
    const minutes = build(list, "1m").map((candle) => roundTrip(encodeCandle(candle)));
    const later = T0 + 10 * 60 * M;
    for (const timeframe of ["5m", "15m", "30m", "1h", "4h"] as Timeframe[]) {
      const built = buildCandles(minutes, timeframe, later);
      const direct = build(list, timeframe);
      expect(built.map((candle) => candle.t)).toEqual(direct.map((candle) => candle.openTime));
      built.forEach((record, i) => expectSameCandle(decodeCandle(record, timeframe, 3), direct[i]));
    }
  });

  test("a candle is full only when it is finished and all its minutes were recorded in full", () => {
    const minutes = build(prints(10, 5), "1m").map((candle) => encodeCandle(candle));
    const now = T0 + 9 * M + 30_000; // in the tenth minute: the second 5m candle is open
    const [first, second] = buildCandles(minutes.slice(0, 9), "5m", now);
    expect(first).toMatchObject({ t: T0, m: 5, full: true, open: false });
    expect(second).toMatchObject({ t: T0 + 5 * M, m: 4, full: false, open: true });
    // A missing minute, or one the recorder saw only in part.
    expect(buildCandles(minutes.filter((_, i) => i !== 2).slice(0, 8), "5m", now)[0]).toMatchObject({ m: 4, full: false });
    const partial = minutes.map((minute, i) => (i === 0 ? { ...minute, p: 1 as const } : minute));
    expect(buildCandles(partial.slice(0, 9), "5m", now)[0]).toMatchObject({ m: 5, full: false, p: 1 });
    // The open candle keeps only the minutes that ended by openBefore.
    expect(buildCandles(minutes.slice(0, 9), "5m", now, T0 + 7 * M)[1]).toMatchObject({ m: 2, open: true });
  });

  test("the recorded part of an open candle merged into the live part equals the candle built from all prints", () => {
    const list = prints(5, 20);
    const whole = build(list, "5m")[0];
    const early = build(list.filter((t) => t.timestamp < T0 + 3 * M), "1m").map((candle) => encodeCandle(candle));
    const part = decodeCandle(buildCandles(early, "5m", T0 + 4 * M)[0], "5m", 3);
    const live = build(list.filter((t) => t.timestamp >= T0 + 3 * M), "5m")[0];
    mergeEarlierPart(live, part, 3);
    expectSameCandle(live, whole);
  });

  test("the venue set key ignores order and changes with the set; the stream folder is a safe name", () => {
    expect(venueSetKey(["b", "a"])).toBe(venueSetKey(["a", "b"]));
    expect(venueSetKey(["a", "b"])).not.toBe(venueSetKey(["a", "c"]));
    expect(venueSetKey(VENUES)).toMatch(/^[0-9a-f]{8}$/);
    expect(streamName("BTCUSDT", "0123abcd", 10)).toBe("BTCUSDT/0123abcd-t10");
    expect(streamName("ETHUSDT", "0123abcd", 0.5)).toBe("ETHUSDT/0123abcd-t0p5");
  });
});

describe("day files", () => {
  let dir: string;
  const stream = streamName("BTCUSDT", "0123abcd", 10);
  const record = (t: number, v: number, partial = false): CandleRecord => ({
    t, o: 1, h: 2, l: 0.5, c: 1.5, v, d: 0, n: 2, vv: {}, lv: [[10, v / 2, v / 2, 1, 1, v / 2]],
    ...(partial ? { p: 1 as const } : {}),
  });

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "chart-history-"));
    jest.spyOn(Date, "now").mockReturnValue(T0 + DAY_MS + 5 * M);
  });
  afterEach(() => {
    jest.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });

  test("one file per UTC day; the last full copy of a minute wins, a partial copy only when it is the only one", async () => {
    const archive = new CandleArchive(dir);
    const nextDay = T0 + DAY_MS;
    await archive.append(stream, record(T0, 1));
    await archive.append(stream, record(T0, 2)); // amended by a late print
    await archive.append(stream, record(T0, 9, true)); // a restarted recorder's partial copy
    await archive.append(stream, record(T0 + M, 3, true)); // partial, and the only copy
    await archive.append(stream, record(nextDay, 4));
    expect(readdirSync(path.join(dir, "BTCUSDT", "0123abcd-t10")).sort()).toEqual(["2026-11-23.jsonl", "2026-11-24.jsonl"]);
    const read = await readMinutes(dir, stream, T0 - M, nextDay + M);
    expect(read.map((r) => [r.t, r.v, r.p ?? 0])).toEqual([[T0, 2, 0], [T0 + M, 3, 1], [nextDay, 4, 0]]);
    expect((await readMinutes(dir, stream, T0 + M, nextDay)).map((r) => r.t)).toEqual([T0 + M]);
  });

  test("days that ended before the retention window are deleted, the rest kept", async () => {
    const folder = path.join(dir, "BTCUSDT", "0123abcd-t10");
    mkdirSync(folder, { recursive: true });
    for (const day of ["2026-11-14", "2026-11-15", "2026-11-16", "2026-11-22", "2026-11-23"]) writeFileSync(path.join(folder, `${day}.jsonl`), "");
    writeFileSync(path.join(folder, "notes.txt"), "");
    expect(await new CandleArchive(dir, 7).prune(Date.UTC(2026, 10, 23, 12, 0, 0))).toBe(2);
    expect(readdirSync(folder).sort()).toEqual(["2026-11-16.jsonl", "2026-11-22.jsonl", "2026-11-23.jsonl", "notes.txt"]);
  });

  test("lines that do not parse or check out are skipped", async () => {
    const folder = path.join(dir, "BTCUSDT", "0123abcd-t10");
    mkdirSync(folder, { recursive: true });
    const lines = [JSON.stringify(record(T0, 1)), "{not json", JSON.stringify({ t: T0 + M }), JSON.stringify(record(T0 + 2 * M + 5, 1)), ""];
    writeFileSync(path.join(folder, "2026-11-23.jsonl"), lines.join("\n"));
    expect((await readMinutes(dir, stream, T0, T0 + DAY_MS)).map((r) => r.t)).toEqual([T0]);
  });

  test("the retention setting is checked", () => {
    expect(retentionDays(undefined)).toBe(7);
    expect(retentionDays("14")).toBe(14);
    expect(retentionDays("0")).toBe(7);
    expect(retentionDays("abc")).toBe(7);
  });
});

describe("recorder", () => {
  const [a, b] = build(prints(2, 10), "1m");

  function setup(startedAt = 0) {
    const writes: { stream: string; record: CandleRecord }[] = [];
    const archive = {
      append: async (stream: string, record: CandleRecord) => {
        writes.push({ stream, record });
      },
    } as unknown as CandleArchive;
    return { writes, recorder: new CandleRecorder(archive, "BTCUSDT", "0123abcd", { startedAt }) };
  }

  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  test("a minute is written 10 s after it closes, and once more when the next closes if late prints changed it", () => {
    const { writes, recorder } = setup();
    recorder.onCandle(a, 10);
    jest.advanceTimersByTime(9_999);
    expect(writes).toHaveLength(0);
    jest.advanceTimersByTime(1);
    expect(writes.map((w) => [w.stream, w.record.t])).toEqual([["BTCUSDT/0123abcd-t10", a.openTime]]);
    for (let i = 1; i <= 5; i++) {
      recorder.onCandle({ ...a, volume: a.volume + i }, 10); // late prints keep amending it
      jest.advanceTimersByTime(5_000);
    }
    expect(writes).toHaveLength(1);
    recorder.onCandle(b, 10);
    expect(writes).toHaveLength(2);
    expect(writes[1].record.t).toBe(a.openTime);
    expect(writes[1].record.v).toBeCloseTo(a.volume + 5, 6);
    jest.advanceTimersByTime(10_000);
    expect(writes.map((w) => w.record.t)).toEqual([a.openTime, a.openTime, b.openTime]);
  });

  test("an unchanged minute is not written again; one not written yet goes out when the next closes", async () => {
    const c = build(prints(3, 10), "1m")[2];
    const { writes, recorder } = setup(b.openTime);
    recorder.onCandle(a, 10);
    recorder.onCandle(b, 10); // a was not written yet: now, and partial (it opened before the start)
    expect(writes.map((w) => [w.record.t, w.record.p ?? 0])).toEqual([[a.openTime, 1]]);
    jest.advanceTimersByTime(10_000);
    recorder.onCandle(c, 10); // b did not change after its write
    expect(writes.map((w) => [w.record.t, w.record.p ?? 0])).toEqual([[a.openTime, 1], [b.openTime, 0]]);
    await recorder.flush(); // shutdown
    expect(writes.map((w) => w.record.t)).toEqual([a.openTime, b.openTime, c.openTime]);
  });

  test("the store watcher reports each close and amendment, not a reset", () => {
    const store = createTerminalStore();
    const seen: number[] = [];
    const off = watchFinishedCandles(store, (candle, tick) => seen.push(candle.openTime + tick));
    store.getState().finalizeCandle(a);
    store.getState().amendLastCandle({ ...a, volume: a.volume + 1 });
    store.getState().finalizeCandle(b);
    store.getState().resetMarketData();
    off();
    store.getState().finalizeCandle(a);
    expect(seen).toEqual([a.openTime + 10, a.openTime + 10, b.openTime + 10]);
  });
});
