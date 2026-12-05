// ============================================================
// Absorption, per venue and with a zone that widens in fast markets.
// Upstream's detector mixed all venues in one window and tested one tick:
// with USD-quoted venues ~$70 below the USDT ones and 10-second ranges of
// $120+, it found nothing for days (2026-12-03 to 05).
// ============================================================

import { AbsorptionDetector, DEFAULT_ABSORPTION } from "@/lib/engine/microstructure";
import type { MicroEvent } from "@/lib/engine/microstructure";
import type { NormalizedTrade, Venue } from "@/lib/types/market";

let tid = 0;
const trade = (venue: Venue, price: number, quantity: number, side: "buy" | "sell", timestamp: number): NormalizedTrade => ({
  id: `t${++tid}`, venue, symbol: "BTCUSDT", timestamp, localTimestamp: timestamp, price, quantity, quoteVolume: price * quantity, side, marketType: "perpetual",
});

/** Six quiet windows: `n` prints of 1 unit alternating between `price` and `price + step`. */
function warmUp(d: AbsorptionDetector, venue: Venue, price: number, step: number, n = 10) {
  for (let w = 0; w < 6; w++) {
    for (let i = 0; i < n; i++) d.onTrade(trade(venue, price + (i % 2) * step, 1, i % 2 ? "buy" : "sell", w * 10_000 + i * 500 + (venue === "deribit" ? 250 : 0)));
  }
}

describe("absorption per venue", () => {
  test("a USD venue trading ~$70 lower no longer breaks 'price held' on a USDT venue", () => {
    const d = new AbsorptionDetector(10);
    warmUp(d, "bybit-futures", 60_000, 10);
    warmUp(d, "deribit", 59_930, 10);
    // Window 6: Bybit sellers hit 60,000 thirty times, price holds; Deribit trades $70 lower meanwhile.
    for (let i = 0; i < 30; i++) d.onTrade(trade("bybit-futures", 60_000, 1, "sell", 60_000 + i * 200));
    for (let i = 0; i < 5; i++) d.onTrade(trade("deribit", 59_930, 1, "sell", 61_000 + i * 1_000));
    d.onTrade(trade("bybit-futures", 60_010, 1, "buy", 69_500));
    const events: MicroEvent[] = [
      ...d.onTrade(trade("bybit-futures", 60_010, 1, "buy", 70_000)),
      ...d.onTrade(trade("deribit", 59_940, 1, "buy", 70_100)),
    ];
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ kind: "absorption", side: "bid", price: 60_000, volume: 30, venue: "bybit-futures" });
    expect(events[0].ratio).toBeCloseTo(3);
    expect(events[0].zone).toBeUndefined(); // a calm venue: one tick
  });

  test("each venue has its own average", () => {
    const d = new AbsorptionDetector(10);
    warmUp(d, "bybit-futures", 60_000, 10, 10); // 10 a window
    warmUp(d, "kraken-futures", 60_000, 10, 4); // 4 a window
    // Kraken: 6 units sold at one level in 3 prints is 1.5× its own average window.
    for (let i = 0; i < 3; i++) d.onTrade(trade("kraken-futures", 60_000, 2, "sell", 61_000 + i * 1_000));
    const events = d.onTrade(trade("kraken-futures", 60_010, 1, "buy", 70_000));
    expect(events.map((e) => [e.venue, e.side, e.volume])).toEqual([["kraken-futures", "bid", 6]]);
  });
});

describe("absorption in a fast market", () => {
  // Warm-up windows that each span 12 ticks ($120), like 2026-12-04.
  function fastWarmUp(d: AbsorptionDetector) {
    for (let w = 0; w < 6; w++) {
      for (let i = 0; i < 13; i++) d.onTrade(trade("binance-futures", 60_000 + i * 10, 10 / 13, i % 2 ? "buy" : "sell", w * 10_000 + i * 700));
    }
  }
  // Window 6: sellers hit 60,000–60,020 thirty times; price never trades below 60,000.
  function heavySellingInAZone(d: AbsorptionDetector) {
    for (let i = 0; i < 30; i++) d.onTrade(trade("binance-futures", 60_000 + (i % 3) * 10, 1, "sell", 60_000 + i * 250));
    d.onTrade(trade("binance-futures", 60_030, 1, "buy", 69_000));
    return d.onTrade(trade("binance-futures", 60_030, 1, "buy", 70_000));
  }

  test("the zone widens with the venue's recent ranges, so selling spread over three ticks counts", () => {
    const d = new AbsorptionDetector(10);
    fastWarmUp(d);
    const events = heavySellingInAZone(d);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ side: "bid", volume: 30, zone: { low: 60_000, high: 60_020 } });
  });

  test("a one-tick zone would have missed it: no single tick holds half the selling", () => {
    const d = new AbsorptionDetector(10, { ...DEFAULT_ABSORPTION, zoneDivisor: 1_000 });
    fastWarmUp(d);
    expect(heavySellingInAZone(d)).toHaveLength(0);
  });

  test("the price breaking well below the zone still rules it out", () => {
    const d = new AbsorptionDetector(10);
    fastWarmUp(d);
    for (let i = 0; i < 30; i++) d.onTrade(trade("binance-futures", 60_000 + (i % 3) * 10, 1, "sell", 60_000 + i * 250));
    d.onTrade(trade("binance-futures", 59_900, 1, "sell", 69_000)); // 10 ticks below: beyond a 3-tick slack
    expect(d.onTrade(trade("binance-futures", 59_900, 1, "sell", 70_000))).toHaveLength(0);
  });
});

describe("absorption needs repeated prints", () => {
  test("one big print into a level is not absorption", () => {
    const d = new AbsorptionDetector(10);
    warmUp(d, "okx-futures", 60_000, 10);
    d.onTrade(trade("okx-futures", 60_000, 40, "sell", 61_000));
    d.onTrade(trade("okx-futures", 60_000, 1, "sell", 62_000));
    expect(d.onTrade(trade("okx-futures", 60_010, 1, "buy", 70_000))).toHaveLength(0);
  });
});

describe("absorption against the whole market", () => {
  test("a thin venue's absorption of a few coins does not count next to a busy market", () => {
    const d = new AbsorptionDetector(10);
    warmUp(d, "binance-futures", 60_000, 10, 100); // 100 a window
    warmUp(d, "kraken-futures", 60_000, 10, 4); // 4 a window
    // Kraken: 6 units in 3 prints is 1.5× its own average, but under 10% of the market's ~104.
    for (let i = 0; i < 3; i++) d.onTrade(trade("kraken-futures", 60_000, 2, "sell", 61_000 + i * 1_000));
    expect(d.onTrade(trade("kraken-futures", 60_010, 1, "buy", 70_000))).toHaveLength(0);

    const alone = new AbsorptionDetector(10); // the same Kraken flow, viewed alone
    warmUp(alone, "kraken-futures", 60_000, 10, 4);
    for (let i = 0; i < 3; i++) alone.onTrade(trade("kraken-futures", 60_000, 2, "sell", 61_000 + i * 1_000));
    expect(alone.onTrade(trade("kraken-futures", 60_010, 1, "buy", 70_000))).toHaveLength(1);
  });
});
