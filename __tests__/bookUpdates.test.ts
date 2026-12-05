// ============================================================
// Book updates without the per-message cost. Kraken Futures sends one book
// level per message (~900 a second for BTC), and every message used to sort
// its whole book (~1,500 levels a side) and merge all venues' books again.
// The books that come out must stay exactly the same.
// ============================================================

import { EventEmitter } from "events";
import type { NormalizedOrderBook, Venue } from "@/lib/types/market";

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
// Count merges; the real function still does the work.
jest.mock("@/lib/aggregation/marketAggregation", () => {
  const actual = jest.requireActual("@/lib/aggregation/marketAggregation");
  return { ...actual, aggregateBooks: jest.fn(actual.aggregateBooks) };
});

import { aggregateBooks, computeBandObi } from "@/lib/aggregation/marketAggregation";
import { BOOK_DEPTH, SortedPrices } from "@/lib/adapters/book";
import { KrakenFuturesAdapter } from "@/lib/adapters/kraken";
import { computeOBI } from "@/lib/engine/orderFlowEngine";
import { MarketDataManager } from "@/lib/managers/marketDataManager";
import { createTerminalStore } from "@/lib/store/terminalStore";

/** Small deterministic PRNG, so a failure can be replayed. */
function random(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** What emitBook gives: the whole side sorted, best first, cut to BOOK_DEPTH. */
function sortedTop(side: ReadonlyMap<number, number>, descending: boolean) {
  return [...side.entries()]
    .sort((a, b) => (descending ? b[0] - a[0] : a[0] - b[0]))
    .slice(0, BOOK_DEPTH)
    .map(([price, size]) => ({ price, size }));
}

describe("SortedPrices", () => {
  test("stays in the order a full sort gives, through adds, removes and resets", () => {
    for (const descending of [true, false]) {
      const next = random(descending ? 1 : 2);
      const order = new SortedPrices(descending);
      const sizes = new Map<number, number>();
      for (let step = 0; step < 5_000; step++) {
        const price = 50_000 + Math.floor(next() * 400) * 0.5;
        if (next() < 0.6) {
          if (!sizes.has(price)) order.add(price);
          sizes.set(price, 1 + Math.floor(next() * 9));
        } else if (sizes.delete(price)) {
          order.remove(price);
        }
        if (step === 2_500) order.reset(sizes.keys());
        if (step % 97 === 0 || step === 4_999) {
          expect(order.size).toBe(sizes.size);
          const top = order.top(BOOK_DEPTH, sizes, "kraken-futures").map(({ price, size }) => ({ price, size }));
          expect(top).toEqual(sortedTop(sizes, descending));
        }
      }
    }
  });
});

describe("Kraken Futures book", () => {
  const feed = (adapter: KrakenFuturesAdapter, payload: unknown) =>
    (adapter as unknown as { handleMessage: (message: unknown) => void }).handleMessage(payload);
  const levels = (book: NormalizedOrderBook["bids"]) => book.map(({ price, size }) => ({ price, size }));

  test("every message gives the same book as sorting all its levels", () => {
    const adapter = new KrakenFuturesAdapter("BTCUSDT");
    const books: NormalizedOrderBook[] = [];
    adapter.on("orderbook", (b: NormalizedOrderBook) => books.push(b));
    const next = random(7);
    const product_id = "PF_XBTUSD";
    // A deep snapshot: 600 bids below 50,000 and 600 asks above it.
    const snapshot = (seq: number) => ({
      feed: "book_snapshot",
      product_id,
      seq,
      bids: Array.from({ length: 600 }, (_, i) => ({ price: 49_999.5 - i * 0.5, qty: 1 + (i % 7) })),
      asks: Array.from({ length: 600 }, (_, i) => ({ price: 50_000 + i * 0.5, qty: 1 + (i % 5) })),
    });
    const check = () => {
      const book = books.at(-1)!;
      const sides = adapter.depthSides()!;
      expect(levels(book.bids)).toEqual(sortedTop(sides.bids, true));
      expect(levels(book.asks)).toEqual(sortedTop(sides.asks, false));
      expect(book.bids).toHaveLength(Math.min(BOOK_DEPTH, sides.bids.size));
    };

    feed(adapter, snapshot(100));
    check();
    let seq = 100;
    for (let i = 0; i < 3_000; i++) {
      const buy = next() < 0.5;
      // Near the touch, where most changes are, and now and then far out.
      const offset = Math.floor(next() * (next() < 0.9 ? 80 : 700)) * 0.5;
      const price = buy ? 49_999.5 - offset : 50_000 + offset;
      const qty = next() < 0.35 ? 0 : Math.round(next() * 50) / 10;
      feed(adapter, { feed: "book", product_id, seq: ++seq, side: buy ? "buy" : "sell", price, qty });
      check();
    }
    expect(books).toHaveLength(3_001);

    // A gap in seq drops the book; the next snapshot starts it again.
    feed(adapter, { feed: "book", product_id, seq: seq + 5, side: "buy", price: 49_000, qty: 1 });
    expect(adapter.depthSides()).toBeNull();
    feed(adapter, snapshot(500));
    check();
    feed(adapter, { feed: "book", product_id, seq: 501, side: "sell", price: 50_000, qty: 0 });
    check();
    expect(books.at(-1)!.asks[0].price).toBe(50_000.5);
  });
});

describe("merged book", () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(1_700_000_000_000);
    fakes.clear();
    (aggregateBooks as jest.Mock).mockClear();
  });
  afterEach(() => jest.useRealTimers());

  test("is built once per batch, from each venue's latest book", () => {
    const actual = jest.requireActual("@/lib/aggregation/marketAggregation") as typeof import("@/lib/aggregation/marketAggregation");
    const store = createTerminalStore();
    const manager = new MarketDataManager(store);
    const venues: Venue[] = ["bybit-futures", "kraken-futures"];
    manager.subscribe("all-perps", "BTCUSDT", "perpetual", "1m", 10, 3, venues);
    const t0 = Date.now();
    const latest = new Map<Venue, NormalizedOrderBook>();
    const book = (venue: Venue, i: number): NormalizedOrderBook => ({
      venue,
      symbol: "BTCUSDT",
      timestamp: t0 + i,
      localTimestamp: t0 + i,
      bids: [{ price: 49_990 - (i % 3) * 10, size: 1 + i }, { price: 49_970, size: 2 }],
      asks: [{ price: 50_010 + (i % 4) * 10, size: 2 + i }, { price: 50_060, size: 1 }],
    });
    for (let i = 0; i < 200; i++) {
      const venue = venues[i % 2];
      const b = book(venue, i);
      latest.set(venue, b);
      fakes.get(venue)!.emit("orderbook", b);
    }
    expect(aggregateBooks).not.toHaveBeenCalled();
    jest.advanceTimersByTime(60);

    expect(aggregateBooks).toHaveBeenCalledTimes(1);
    const expected = actual.aggregateBooks(latest)!;
    const state = store.getState();
    expect(state.aggregatedBook).toEqual(expected);
    const { bidVolume, askVolume } = computeBandObi(latest, expected);
    expect(state.obiHistory.at(-1)).toEqual({ timestamp: t0 + 199, value: computeOBI(bidVolume, askVolume), bidVolume, askVolume });

    // Nothing new: no merge, and the store keeps its book.
    jest.advanceTimersByTime(200);
    expect(aggregateBooks).toHaveBeenCalledTimes(1);
    expect(store.getState().aggregatedBook).toBe(state.aggregatedBook);
    manager.disconnect();
  });
});
