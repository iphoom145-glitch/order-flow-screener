/**
 * @jest-environment node
 */
// ============================================================
// Liquidations one by one in the research archive (for the liquidation
// map), and Gate's liquidation feed, which carries its time in `time`.
// ============================================================

import { GateFuturesAdapter } from "@/lib/adapters/gate";
import { encodeMinute } from "@/lib/export/minuteArchive";
import { MinuteFlow } from "@/lib/export/orderflowSnapshot";
import { parseFlowLine } from "@/lib/liqmap/archive";
import type { NormalizedLiquidation, Venue } from "@/lib/types/market";

const M = 60_000;
const T0 = Date.UTC(2026, 10, 30, 12, 0);

function liquidation(venue: Venue, timestamp: number, price: number, quantity: number, side: "long" | "short"): NormalizedLiquidation {
  return { id: `${venue}-${timestamp}`, venue, symbol: "BTCUSDT", timestamp, localTimestamp: timestamp, price, quantity, quoteVolume: price * quantity, side };
}

describe("archive line", () => {
  test("lists the minute's liquidations, oldest first, and the map reads them back", () => {
    const flow = new MinuteFlow(10, 100_000);
    flow.addLiquidation(liquidation("bybit-futures", T0 + 30_000, 59_000, 2, "long"));
    flow.addLiquidation(liquidation("gate-futures", T0 + 10_000, 59_100, 0.5, "short"));
    const record = encodeMinute(flow.get(T0)!, { partial: false, bigPrintUSD: 100_000, state: null, events: [] });
    expect(record.liqs).toEqual([
      { tMs: T0 + 10_000, venue: "gate", side: "short", price: 59_100, usd: 29_550, qtyBase: 0.5 },
      { tMs: T0 + 30_000, venue: "bybit", side: "long", price: 59_000, usd: 118_000, qtyBase: 2 },
    ]);
    expect(record.liqLongUSD).toBe(118_000);

    const parsed = parseFlowLine(JSON.stringify({ ...record, open: 59_050, high: 59_120, low: 58_990, close: 59_010 }))!;
    expect(parsed.minute.listed).toBe(true);
    expect(parsed.events!.map((e) => [e.venue, e.side, e.usd])).toEqual([["gate", "short", 29_550], ["bybit", "long", 118_000]]);
  });

  test("a minute restored after a restart does not claim a complete list", () => {
    const flow = new MinuteFlow(10, 100_000);
    flow.addLiquidation(liquidation("binance-futures", T0 + 5_000, 59_000, 1, "long"));
    const saved = flow.save();
    const restored = new MinuteFlow(10, 100_000);
    expect(restored.restore(saved, T0 + 2 * M)).toBe(1);
    restored.addLiquidation(liquidation("okx-futures", T0 + 50_000, 59_000, 1, "short"));
    const record = encodeMinute(restored.get(T0)!, { partial: true, bigPrintUSD: 100_000, state: null, events: [] });
    expect(record.liqs).toBeUndefined();
    expect(record.liqShortUSD).toBe(59_000); // totals still count it
    expect(parseFlowLine(JSON.stringify({ ...record, open: 1, high: 1, low: 1, close: 1 }))!.minute.listed).toBe(false);
  });
});

describe("Gate liquidations", () => {
  const feed = (adapter: GateFuturesAdapter, payload: unknown) =>
    (adapter as unknown as { handleMessage: (message: unknown) => void }).handleMessage(payload);

  test("take their time from `time` (ms), as the live feed sends it, or from `time_ms`", () => {
    const adapter = new GateFuturesAdapter("BTCUSDT");
    (adapter as unknown as { multiplier: number }).multiplier = 0.0001;
    const seen: NormalizedLiquidation[] = [];
    adapter.on("liquidation", (l: NormalizedLiquidation) => seen.push(l));
    // As captured from the live feed: a positive size is a forced buy, i.e. a short closed.
    feed(adapter, { channel: "futures.public_liquidates", event: "update", result: [{ contract: "BTC_USDT", price: 61_615, size: 1861, time: 1_795_996_092_000 }] });
    feed(adapter, { channel: "futures.public_liquidates", event: "update", result: [{ contract: "BTC_USDT", price: "60000", size: -300, time_ms: 1_795_996_100_000 }] });
    feed(adapter, { channel: "futures.public_liquidates", event: "update", result: [{ contract: "BTC_USDT", price: 60_000, size: -1 }] }); // no time: dropped
    expect(seen.map((l) => [l.timestamp, l.side, l.price])).toEqual([
      [1_795_996_092_000, "short", 61_615],
      [1_795_996_100_000, "long", 60_000],
    ]);
    expect(seen[0].quantity).toBeCloseTo(0.1861);
  });
});
