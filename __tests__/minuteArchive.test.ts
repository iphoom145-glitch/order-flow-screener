/**
 * @jest-environment node
 */
// ============================================================
// Research archive: one line per finished minute (flow, liquidations,
// open interest, the state right after it closed and its events), written
// once after it settles and carried on across restarts; and the candle
// archive's keep-everything mode.
// ============================================================

import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { MinuteRecorder, encodeMinute, eventsIn, minuteState, type MinuteRecord, type MinuteSource } from "@/lib/export/minuteArchive";
import { MinuteFlow, type OrderflowSnapshot, type SnapshotEvent } from "@/lib/export/orderflowSnapshot";
import { CandleArchive, lastRecordTime } from "@/lib/history/candleArchive";
import type { NormalizedLiquidation, NormalizedTrade, Venue } from "@/lib/types/market";

const M = 60_000;
const T0 = Date.UTC(2026, 10, 23, 23, 57, 0); // three minutes before a UTC day ends

function trade(id: string, venue: Venue, timestamp: number, price: number, quantity: number, side: "buy" | "sell"): NormalizedTrade {
  return { id, venue, symbol: "BTCUSDT", timestamp, localTimestamp: timestamp, price, quantity, quoteVolume: price * quantity, side, marketType: "perpetual" };
}

function liquidation(id: string, venue: Venue, timestamp: number, price: number, quantity: number, side: "long" | "short"): NormalizedLiquidation {
  return { id, venue, symbol: "BTCUSDT", timestamp, localTimestamp: timestamp, price, quantity, quoteVolume: price * quantity, side };
}

const event = (type: SnapshotEvent["type"], tMs: number): SnapshotEvent => ({
  type, side: "bid", price: 63_000, sizeBase: 1, usd: 63_000, venue: "bybit", tMs, note: type,
});

function snapshotWith(events: SnapshotEvent[]): OrderflowSnapshot {
  return {
    price: { last: 63_100, mid: 63_099.5, markAvg: 63_110, indexAvg: 63_140 },
    derivatives: {
      oiTotalUSD: 2.2e10,
      oiByVenue: [{ venue: "binance", oiUSD: 5.8e9 }],
      funding8hAvgPct: 0.0044,
      fundingMethod: "oi-weighted",
      fundingByVenue: [{ venue: "binance", ratePct: 0.0062, intervalH: 8, nextFundingMs: T0 + 3 * M }],
      basisBp: -5.2,
    },
    book: {
      imbalance: 0.3,
      imbalanceBand: "±10bp",
      depth: { bp10: { bidBase: 1735, askBase: 940, bidAskRatio: 1.85 }, bp25: { bidBase: 3905, askBase: 2202, bidAskRatio: 1.77 } },
      walls: [{ side: "bid", price: 63_000, sizeBase: 1029.6, venue: "binance" }],
    },
    venueTable: [{ venue: "binance", last: 63_100, vsMidBp: 0.1, volShare1hPct: 32.8, leadLagMs: 0, status: "in sync" }],
    venues: { configured: ["binance"], live: ["binance"], stale: [] },
    health: { feedLagMs: 40, notes: [] },
    events,
  } as unknown as OrderflowSnapshot;
}

/** A minute with three prints (one of them big), two liquidations and an open interest sample. */
function busyMinute(flow: MinuteFlow, start: number): void {
  flow.markCovered(start + 1_000);
  flow.addTrade(trade(`${start}-a`, "binance-futures", start + 5_000, 63_000, 1.5, "buy"));
  flow.addTrade(trade(`${start}-b`, "bybit-futures", start + 20_000, 63_010, 0.5, "sell"));
  flow.addTrade(trade(`${start}-c`, "okx-futures", start + 40_000, 63_020, 2, "buy")); // $126,040: a big print
  flow.addLiquidation(liquidation(`${start}-l`, "binance-futures", start + 25_000, 62_990, 0.2, "long"));
  flow.addLiquidation(liquidation(`${start}-s`, "bybit-futures", start + 26_000, 63_050, 0.1, "short"));
  flow.setOpenInterest(start + 30_000, 2.2e10);
}

function source(flow: MinuteFlow, events: SnapshotEvent[] = []): MinuteSource & { snapshots: number } {
  const s = {
    snapshots: 0,
    bigPrintUSD: 100_000,
    flowMinute: (start: number) => flow.get(start),
    get flowCoveredSince() {
      return flow.coveredSince;
    },
    snapshot: () => {
      s.snapshots++;
      return snapshotWith(events);
    },
  };
  return s;
}

/** The lines of a day file that parse (a line cut short by a crash does not). */
function linesOf(file: string): MinuteRecord[] {
  const out: MinuteRecord[] = [];
  for (const line of readFileSync(file, "utf8").split("\n")) {
    try {
      if (line) out.push(JSON.parse(line) as MinuteRecord);
    } catch {
      // skipped, as readers do
    }
  }
  return out;
}

describe("a minute's line", () => {
  test("holds the minute's flow, liquidations and open interest, the state and only that minute's events", () => {
    const flow = new MinuteFlow(10, 100_000);
    busyMinute(flow, T0);
    const inside = [event("stackedImbalance", T0), event("iceberg", T0 + 10_000)];
    const events = [inside[1], event("absorption", T0 + M), inside[0], event("bigPrint", T0 - 1)];
    const snapshot = snapshotWith(events);
    const at = T0 + M + 15_000;
    const record = encodeMinute(flow.get(T0)!, { partial: false, bigPrintUSD: 100_000, state: minuteState(snapshot, at), events: eventsIn(events, T0) });
    expect(record).toEqual({
      v: 1,
      t: T0,
      covered: true,
      open: 63_000,
      high: 63_020,
      low: 63_000,
      close: 63_020,
      volumeBase: 4,
      buyBase: 3.5,
      sellBase: 0.5,
      deltaBase: 3,
      volumeUSD: 252_045,
      buyUSD: 220_540,
      sellUSD: 31_505,
      trades: 3,
      bigPrintUSD: 100_000,
      bigCount: 1,
      bigBuyUSD: 126_040,
      bigSellUSD: 0,
      liqLongUSD: 12_598,
      liqShortUSD: 6_305,
      liqLongCount: 1,
      liqShortCount: 1,
      liqQtyBase: 0.3,
      liqByVenueUSD: { binance: 12_598, bybit: 6_305 },
      largestLiq: { side: "long", usd: 12_598, price: 62_990, qtyBase: 0.2, venue: "binance", tMs: T0 + 25_000 },
      // Each liquidation, for the liquidation map (lines from 2026-11-30 on).
      liqs: [
        { tMs: T0 + 25_000, venue: "binance", side: "long", price: 62_990, usd: 12_598, qtyBase: 0.2 },
        { tMs: T0 + 26_000, venue: "bybit", side: "short", price: 63_050, usd: 6_305, qtyBase: 0.1 },
      ],
      oiUSD: 2.2e10,
      state: {
        at,
        price: snapshot.price,
        derivatives: snapshot.derivatives,
        book: snapshot.book,
        venues: snapshot.venueTable,
        stale: [],
        feedLagMs: 40,
      },
      events: inside,
    });
    expect(encodeMinute(flow.get(T0)!, { partial: true, bigPrintUSD: 100_000, state: null, events: [] }).p).toBe(1);
  });

  test("a minute without prints keeps nulls for its prices", () => {
    const flow = new MinuteFlow(10, 100_000);
    flow.markCovered(T0 + 1_000);
    const record = encodeMinute(flow.get(T0)!, { partial: false, bigPrintUSD: 100_000, state: null, events: [] });
    expect(record).toMatchObject({ covered: true, open: null, high: null, low: null, close: null, volumeBase: 0, trades: 0, largestLiq: null, oiUSD: null });
    expect(JSON.stringify(record)).not.toMatch(/Infinity|NaN/);
  });
});

describe("minute recorder", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "minute-archive-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  test("each minute is written once, 15 s after it closed; the gap is marked partial, late catch-up gets no state", async () => {
    const flow = new MinuteFlow(10, 100_000);
    busyMinute(flow, T0);
    busyMinute(flow, T0 + M);
    // T0 + 2M: nothing recorded (no line); T0 + 3M is the next UTC day
    busyMinute(flow, T0 + 3 * M);
    const src = source(flow, [event("iceberg", T0 + 3 * M + 1_000)]);
    const archive = new CandleArchive(dir, 0);
    const recorder = new MinuteRecorder(archive, "BTCUSDT", src, { gapFrom: T0 + 20_000, gapTo: T0 + 35_000 });
    expect(await recorder.resume(T0 + 30_000)).toBeNull();

    await recorder.tick(T0 + M + 14_999);
    expect(readdirSync(dir)).toEqual([]);
    await recorder.tick(T0 + M + 15_000);
    await recorder.tick(T0 + M + 20_000); // nothing new
    await recorder.tick(T0 + 4 * M + 15_000);

    const folder = path.join(dir, "BTCUSDT");
    expect(readdirSync(folder).sort()).toEqual(["2026-11-23.jsonl", "2026-11-24.jsonl"]);
    const first = linesOf(path.join(folder, "2026-11-23.jsonl"));
    expect(first.map((r) => [r.t, r.p ?? 0, r.state?.at ?? null])).toEqual([
      [T0, 1, T0 + M + 15_000],
      [T0 + M, 0, null], // written 2 min 15 s after it closed: no state sample
    ]);
    const second = linesOf(path.join(folder, "2026-11-24.jsonl"));
    expect(second.map((r) => [r.t, r.state?.at ?? null, r.events.map((e) => e.type)])).toEqual([[T0 + 3 * M, T0 + 4 * M + 15_000, ["iceberg"]]]);
    expect(src.snapshots).toBe(2); // only when there was something to write
  });

  test("after a restart it carries on after the last minute in the archive, past a line a crash cut short", async () => {
    // The previous run wrote T0, then died in the middle of the next line.
    mkdirSync(path.join(dir, "BTCUSDT"));
    const file = path.join(dir, "BTCUSDT", "2026-11-23.jsonl");
    writeFileSync(file, `${JSON.stringify({ t: T0 })}\n{"t": ${T0 + M}, "cut`);
    const flow = new MinuteFlow(10, 100_000);
    for (let i = 0; i < 3; i++) busyMinute(flow, T0 + i * M); // the history restored from the saved state
    const recorder = new MinuteRecorder(new CandleArchive(dir, 0), "BTCUSDT", source(flow), { gapFrom: T0 + 2 * M + 10_000, gapTo: T0 + 2 * M + 30_000 });
    expect(await recorder.resume(T0 + 2 * M + 30_000)).toBe(T0);
    await recorder.tick(T0 + 3 * M + 15_000);
    expect(linesOf(file).map((r) => [r.t, r.p ?? 0, !r.state])).toEqual([
      [T0, 0, true], // the earlier run's line (a bare stand-in here)
      [T0 + M, 0, true], // closed before this run was connected: no state sample
      [T0 + 2 * M, 1, false], // the restart's gap; closed after it was connected
    ]);
  });

  test("a failed write is tried again on the next tick", async () => {
    const flow = new MinuteFlow(10, 100_000);
    busyMinute(flow, T0);
    const appendMany = jest.fn().mockRejectedValueOnce(new Error("folder gone")).mockResolvedValue(undefined);
    const errors: unknown[] = [];
    const archive = { dir: path.join(dir, "missing"), appendMany } as unknown as CandleArchive;
    const recorder = new MinuteRecorder(archive, "BTCUSDT", source(flow), { gapFrom: 0, gapTo: 0, onError: (e) => errors.push(e) });
    await recorder.resume(T0);
    await recorder.tick(T0 + M + 15_000);
    await recorder.tick(T0 + M + 20_000);
    await recorder.tick(T0 + M + 25_000);
    expect(errors.map((e) => (e as Error).message)).toEqual(["folder gone"]);
    expect(appendMany.mock.calls.map(([, records]) => (records as MinuteRecord[]).map((r) => r.t))).toEqual([[T0], [T0]]);
  });

  test("on shutdown the minutes that closed are written without waiting for them to settle", async () => {
    const flow = new MinuteFlow(10, 100_000);
    busyMinute(flow, T0);
    busyMinute(flow, T0 + M); // still open at shutdown: not written
    const recorder = new MinuteRecorder(new CandleArchive(dir, 0), "BTCUSDT", source(flow), { gapFrom: 0, gapTo: 0 });
    await recorder.resume(T0);
    await recorder.flush(T0 + M + 2_000);
    expect(linesOf(path.join(dir, "BTCUSDT", "2026-11-23.jsonl")).map((r) => r.t)).toEqual([T0]);
  });
});

describe("keep-everything archive", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "chart-archive-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  test("0 days deletes nothing", async () => {
    const folder = path.join(dir, "BTCUSDT", "0123abcd-t10");
    mkdirSync(folder, { recursive: true });
    for (const day of ["2025-01-01", "2026-11-01", "2026-11-23"]) writeFileSync(path.join(folder, `${day}.jsonl`), "");
    expect(await new CandleArchive(dir, 0).prune(Date.UTC(2026, 10, 23, 12, 0, 0))).toBe(0);
    expect(readdirSync(folder).sort()).toEqual(["2025-01-01.jsonl", "2026-11-01.jsonl", "2026-11-23.jsonl"]);
  });

  test("the last minute of a stream is found in its newest day file that has one", async () => {
    expect(await lastRecordTime(dir, "BTCUSDT")).toBeNull();
    const archive = new CandleArchive(dir, 0);
    await archive.appendMany("BTCUSDT", [{ t: T0 }, { t: T0 + M }, { t: T0 + 3 * M }]); // the last one on the next day
    expect(readdirSync(path.join(dir, "BTCUSDT")).sort()).toEqual(["2026-11-23.jsonl", "2026-11-24.jsonl"]);
    expect(await lastRecordTime(dir, "BTCUSDT")).toBe(T0 + 3 * M);
    writeFileSync(path.join(dir, "BTCUSDT", "2026-11-24.jsonl"), "{damaged\n");
    expect(await lastRecordTime(dir, "BTCUSDT")).toBe(T0 + M);
  });
});
