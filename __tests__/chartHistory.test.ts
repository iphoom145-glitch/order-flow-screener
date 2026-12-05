/**
 * @jest-environment node
 */
// ============================================================
// Recorded candles in the live chart (MarketDataManager.applyHistory)
// and the route that serves them (GET /api/chart-history).
// ============================================================

import { EventEmitter } from "events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Timeframe, Venue } from "@/lib/types/market";

const fakes = new Map<Venue, EventEmitter>();
jest.mock("@/lib/session/adapterPool", () => ({
  acquireAdapter: (venue: Venue) => {
    const adapter = Object.assign(new EventEmitter(), {
      getStatus: () => ({ venue, status: "connecting", lastHeartbeat: 0, reconnectAttempts: 0 }),
    });
    fakes.set(venue, adapter);
    return adapter;
  },
  releaseAdapter: () => undefined,
}));

import { applyTradeToCandle, createEmptyCandle } from "@/lib/engine/orderFlowEngine";
import { MarketDataManager, type RecordedCandle } from "@/lib/managers/marketDataManager";
import { createTerminalStore } from "@/lib/store/terminalStore";
import { decodeCandle, encodeCandle, streamName, venueSetKey } from "@/lib/history/candleHistory";
import { CandleArchive } from "@/lib/history/candleArchive";
import { GET } from "@/app/api/chart-history/route";

const M = 60_000;
const T0 = 1_700_000_100_000; // on a 5-minute boundary
const VENUES: Venue[] = ["bybit-futures", "htx-futures"];

type Print = [price: number, quantity: number, side: "buy" | "sell"];

let seq = 0;
function print(venue: Venue, timestamp: number, price: number, quantity = 1, side: "buy" | "sell" = "buy") {
  return { id: `${venue}-${seq++}`, venue, symbol: "BTCUSDT", timestamp, localTimestamp: timestamp, price, quantity, quoteVolume: price * quantity, side, marketType: "perpetual" as const };
}

function setup(timeframe: Timeframe = "1m") {
  const store = createTerminalStore();
  const manager = new MarketDataManager(store);
  manager.subscribe("all-perps", "BTCUSDT", "perpetual", timeframe, 10, 3, VENUES);
  return { store, manager, fast: fakes.get("bybit-futures")!, slow: fakes.get("htx-futures")! };
}

/** A finished candle as the page gets it back from the route. */
function recorded(openTime: number, prints: Print[], full = true, timeframe: Timeframe = "1m"): RecordedCandle {
  let candle = createEmptyCandle(openTime, timeframe);
  prints.forEach(([price, quantity, side], i) => {
    candle = applyTradeToCandle(candle, print("bybit-futures", openTime + 1_000 + i, price, quantity, side), 10, 3);
  });
  return { candle: decodeCandle(JSON.parse(JSON.stringify(encodeCandle(candle))), timeframe, 3), full };
}

describe("recorded candles in the live chart", () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(T0 + 5 * M + 30_000);
    fakes.clear();
  });
  afterEach(() => jest.useRealTimers());

  it("fill the chart before the page's first candle, and CVD carries on from them", () => {
    const { store, manager, fast } = setup();
    expect(manager.historyView()).toBeNull(); // no print yet, so no price step
    fast.emit("trade", print("bybit-futures", T0 + 5 * M + 20_000, 61_050, 2, "buy"));
    const view = manager.historyView()!;
    expect(view).toMatchObject({ symbol: "BTCUSDT", venue: "all-perps", venues: VENUES, timeframe: "1m", tick: 10 });

    const history = [0, 1, 2, 3, 4].map((m) => recorded(T0 + m * M, [[61_000 + m, 1, "buy"], [61_010, 3, "sell"]])); // delta −2 each
    expect(manager.applyHistory(view, history)).toBe(true);
    jest.advanceTimersByTime(100);
    let s = store.getState();
    expect(s.candles.map((c) => c.openTime)).toEqual([0, 1, 2, 3, 4].map((m) => T0 + m * M));
    expect(s.candles.map((c) => c.cumulativeDelta)).toEqual([-2, -4, -6, -8, -10]);
    expect(s.currentCandle?.cumulativeDelta).toBe(-8);

    fast.emit("trade", print("bybit-futures", T0 + 6 * M + 1_000, 61_060, 1, "sell")); // the page's candle closes
    jest.advanceTimersByTime(100);
    s = store.getState();
    expect(s.candles[s.candles.length - 1]).toMatchObject({ openTime: T0 + 5 * M, cumulativeDelta: -8 });
    expect(s.currentCandle?.cumulativeDelta).toBe(-9);
    manager.disconnect();
  });

  it("replace the page's own copy only with a full one, and never touch the open candle", () => {
    jest.setSystemTime(T0 + 2 * M + 30_000);
    const { store, manager, fast } = setup();
    fast.emit("trade", print("bybit-futures", T0 + M + 50_000, 61_000, 1, "buy")); // the page joined late in minute 1
    fast.emit("trade", print("bybit-futures", T0 + 2 * M + 1_000, 61_000, 1, "buy")); // minute 1 closes
    jest.advanceTimersByTime(100);
    const view = manager.historyView()!;

    expect(manager.applyHistory(view, [recorded(T0 + M, [[61_000, 7, "buy"]], false)])).toBe(false);
    expect(store.getState().candles.map((c) => c.volume)).toEqual([1]);

    manager.applyHistory(view, [recorded(T0 + M, [[61_000, 4, "buy"], [61_020, 1, "sell"]]), recorded(T0 + 2 * M, [[61_000, 9, "buy"]])]);
    jest.advanceTimersByTime(100);
    const s = store.getState();
    expect(s.candles.map((c) => [c.openTime, c.volume, c.delta])).toEqual([[T0 + M, 5, 3]]);
    expect(s.currentCandle).toMatchObject({ openTime: T0 + 2 * M, volume: 1 });
    manager.disconnect();
  });

  it("keep the page's own copy of a candle it saw in full", () => {
    jest.setSystemTime(T0 + 2 * M + 30_000);
    const { store, manager, fast } = setup();
    fast.emit("trade", print("bybit-futures", T0 + 5_000, 61_000, 1, "buy")); // joined during minute 0
    fast.emit("trade", print("bybit-futures", T0 + M + 1_000, 61_000, 1, "buy")); // minute 0 closes, seen in part
    fast.emit("trade", print("bybit-futures", T0 + 2 * M + 1_000, 61_000, 1, "buy")); // minute 1 closes, seen in full
    const view = manager.historyView()!;
    manager.applyHistory(view, [recorded(T0, [[61_000, 5, "buy"]]), recorded(T0 + M, [[61_000, 7, "buy"]])]);
    jest.advanceTimersByTime(100);
    expect(store.getState().candles.map((c) => c.volume)).toEqual([5, 1]);
    manager.disconnect();
  });

  it("replace a candle the page saw only in part while its tab was hidden, and add the ones it missed", () => {
    jest.setSystemTime(T0 + 30_000);
    const { store, manager, fast } = setup();
    fast.emit("trade", print("bybit-futures", T0 + 1_000, 61_000, 1, "buy"));
    jest.setSystemTime(T0 + M + 30_000);
    fast.emit("trade", print("bybit-futures", T0 + M + 1_000, 61_000, 1, "buy")); // minute 1 opens
    jest.setSystemTime(T0 + M + 40_000);
    manager.pause();
    jest.setSystemTime(T0 + 3 * M + 5_000);
    manager.resume();
    fast.emit("trade", print("bybit-futures", T0 + 3 * M + 6_000, 61_000, 1, "buy")); // minute 1 closes; minute 2 was never seen
    const view = manager.historyView()!;
    manager.applyHistory(view, [recorded(T0 + M, [[61_000, 4, "buy"]]), recorded(T0 + 2 * M, [[61_000, 6, "sell"]])]);
    jest.advanceTimersByTime(100);
    expect(store.getState().candles.map((c) => [c.openTime, c.volume])).toEqual([[T0, 1], [T0 + M, 4], [T0 + 2 * M, 6]]);
    manager.disconnect();
  });

  it("add the recorded part of the open candle once", () => {
    jest.setSystemTime(T0 + 3 * M + 30_000);
    const { store, manager, fast } = setup("5m");
    fast.emit("trade", print("bybit-futures", T0 + 3 * M + 20_000, 61_000, 2, "buy"));
    const view = manager.historyView()!;
    const earlier = recorded(T0, [[61_050, 1, "sell"], [61_000, 3, "buy"]], false, "5m").candle; // its first three minutes
    expect(manager.applyHistory(view, [], earlier)).toBe(true);
    expect(manager.applyHistory(view, [], earlier)).toBe(false);
    jest.advanceTimersByTime(100);
    expect(store.getState().currentCandle).toMatchObject({ openTime: T0, volume: 6, delta: 4, open: 61_050, close: 61_000, tradeCount: 3 });
    manager.disconnect();
  });

  it("ignore candles for a view the page has left", () => {
    const { store, manager, fast } = setup();
    fast.emit("trade", print("bybit-futures", T0 + 5 * M + 20_000, 61_000));
    const view = manager.historyView()!;
    const one = [recorded(T0, [[61_000, 1, "buy"]])];
    expect(manager.applyHistory({ ...view, timeframe: "5m" }, one)).toBe(false);
    expect(manager.applyHistory({ ...view, venues: ["bybit-futures"] }, one)).toBe(false);
    expect(store.getState().candles).toHaveLength(0);
    manager.disconnect();
    expect(manager.historyView()).toBeNull();
    expect(manager.applyHistory(view, one)).toBe(false);
  });

  it("do not count a late print twice once the recorded copy replaced the page's", () => {
    jest.setSystemTime(T0 + M + 30_000);
    const { store, manager, fast, slow } = setup();
    fast.emit("trade", print("bybit-futures", T0 + 30_000, 61_000, 1, "buy"));
    fast.emit("trade", print("bybit-futures", T0 + M + 1_000, 61_000, 1, "buy")); // minute 0 closes
    const view = manager.historyView()!;
    // The recorder saw the whole minute: a print the page missed and the late one below.
    manager.applyHistory(view, [recorded(T0, [[61_000, 1, "buy"], [61_000, 2, "sell"], [61_010, 1, "buy"]])]);
    slow.emit("trade", print("htx-futures", T0 + 59_000, 61_000, 2, "sell")); // the late print reaches the page
    jest.advanceTimersByTime(100);
    expect(store.getState().candles.map((c) => [c.volume, c.delta])).toEqual([[4, 0]]);
    manager.disconnect();
  });
});

describe("GET /api/chart-history", () => {
  const NOW = Date.UTC(2026, 10, 23, 8, 12, 30);
  const key = venueSetKey(VENUES);
  const request = (query: string) => new Request(`http://localhost/api/chart-history?${query}`);
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "chart-route-"));
    process.env.ORDERFLOW_CHART_DIR = dir;
    jest.spyOn(Date, "now").mockReturnValue(NOW);
  });
  afterEach(() => {
    jest.restoreAllMocks();
    delete process.env.ORDERFLOW_CHART_DIR;
    rmSync(dir, { recursive: true, force: true });
  });

  it("says so when no recorder is configured", async () => {
    delete process.env.ORDERFLOW_CHART_DIR;
    expect(await (await GET(request("symbol=BTCUSDT"))).json()).toEqual({ available: false });
  });

  it("refuses parameters it cannot check", async () => {
    const good = `venues=${key}&tick=10&timeframe=1m`;
    for (const query of [
      `symbol=..%2Fx&${good}`,
      `symbol=BTCUSDT&venues=zz&tick=10&timeframe=1m`,
      `symbol=BTCUSDT&venues=${key}&tick=0&timeframe=1m`,
      `symbol=BTCUSDT&venues=${key}&tick=10&timeframe=2m`,
      `symbol=BTCUSDT&venues=${key}&tick=10&timeframe=toString`,
      `symbol=BTCUSDT&${good}&openBefore=x`,
    ]) {
      expect((await GET(request(query))).status).toBe(400);
    }
  });

  it("builds the timeframe from the recorded minutes and marks the open candle", async () => {
    const start = Date.UTC(2026, 10, 23, 8, 0, 0);
    const archive = new CandleArchive(dir);
    for (let m = 0; m < 12; m++) {
      // 08:00 … 08:11, every minute finished before NOW (08:12:30)
      const candle = applyTradeToCandle(createEmptyCandle(start + m * M, "1m"), print("bybit-futures", start + m * M + 1_000, 61_000, 1, "buy"), 10, 3);
      await archive.append(streamName("BTCUSDT", key, 10), encodeCandle(candle));
    }
    const query = `symbol=BTCUSDT&venues=${key}&tick=10&timeframe=5m&limit=10`;
    const response = await GET(request(query));
    expect(response.headers.get("cache-control")).toBe("no-store");
    const body = (await response.json()) as { candles: { t: number; m: number; full: boolean; open: boolean; v: number }[] };
    expect(body.candles.map((c) => [c.t, c.m, c.full, c.open, c.v])).toEqual([
      [start, 5, true, false, 5],
      [start + 5 * M, 5, true, false, 5],
      [start + 10 * M, 2, false, true, 2],
    ]);
    // The open candle only up to openBefore; another price step or venue set has none.
    const before = (await (await GET(request(`${query}&openBefore=${NOW - M}`))).json()) as { candles: { m: number }[] };
    expect(before.candles[2].m).toBe(1);
    expect((await (await GET(request(`symbol=BTCUSDT&venues=${key}&tick=5&timeframe=5m`))).json()).candles).toEqual([]);
    expect((await (await GET(request(`symbol=BTCUSDT&venues=0123abcd&tick=10&timeframe=5m`))).json()).candles).toEqual([]);
  });
});
