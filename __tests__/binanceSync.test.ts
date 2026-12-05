/**
 * @jest-environment node
 */
// ============================================================
// Journal sync from Binance: fills → round trips → journal trades.
// No network: a fake reader stands in for the read-only API.
// ============================================================

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { addFunding, roundTrips, syncedFields, type BinanceFill } from "@/lib/journal/binance";
import { syncBinance, type BinanceReader } from "@/lib/journal/binanceSync";
import { killzoneTag } from "@/lib/journal/killzone";
import { readTrades, saveTrade } from "@/lib/journal/store";
import { tradeResult } from "@/lib/journal/types";

let nextId = 1;
const T0 = Date.UTC(2026, 11, 4, 12);
function fill(side: "BUY" | "SELL", qty: number, price: number, minute: number, extra: Partial<BinanceFill> = {}): BinanceFill {
  return {
    id: nextId++, orderId: nextId, symbol: "BTCUSDT", time: T0 + minute * 60_000, side, positionSide: "BOTH",
    price, qty, realizedPnl: 0, commission: qty * price * 0.0004, commissionAsset: "USDT", ...extra,
  };
}

describe("round trips", () => {
  test("a long with an add and a partial close is one trip at volume-weighted prices", () => {
    const trips = roundTrips([
      fill("BUY", 0.01, 50_000, 0),
      fill("BUY", 0.01, 49_000, 5),
      fill("SELL", 0.005, 51_000, 10, { realizedPnl: 0.005 * 1_500 }),
      fill("SELL", 0.015, 52_000, 20, { realizedPnl: 0.015 * 2_500 }),
    ]);
    expect(trips).toHaveLength(1);
    const t = trips[0];
    expect(t).toMatchObject({ side: "long", closeTime: T0 + 20 * 60_000, fills: 4, maxQty: 0.02 });
    expect(t.openNotional / t.openQty).toBeCloseTo(49_500, 6);
    expect(t.closeNotional / t.closeQty).toBeCloseTo(51_750, 6);
    expect(t.realizedPnl).toBeCloseTo(45, 6);
  });

  test("a one-way fill that flips closes the long and opens a short", () => {
    const trips = roundTrips([fill("BUY", 0.01, 50_000, 0), fill("SELL", 0.03, 51_000, 5, { realizedPnl: 10 }), fill("BUY", 0.02, 50_500, 9, { realizedPnl: 10 })]);
    expect(trips.map((t) => [t.side, t.openQty, t.closeQty])).toEqual([
      ["long", 0.01, 0.01],
      ["short", 0.02, 0.02],
    ]);
    // The flipping fill's fee is split by quantity.
    expect(trips[0].commission).toBeCloseTo(0.01 * 50_000 * 0.0004 + 0.03 * 51_000 * 0.0004 / 3, 9);
    expect(trips[0].realizedPnl).toBe(10);
  });

  test("hedge-mode legs are separate trips; an unfinished one stays open", () => {
    const trips = roundTrips([
      fill("BUY", 0.01, 50_000, 0, { positionSide: "LONG" }),
      fill("SELL", 0.01, 50_100, 1, { positionSide: "SHORT" }),
      fill("SELL", 0.01, 50_400, 3, { positionSide: "LONG" }),
    ]);
    expect(trips.map((t) => [t.side, t.closeTime != null])).toEqual([
      ["long", true],
      ["short", false],
    ]);
  });

  test("funding lands on the trip that was open; the journal PnL equals the exchange's net", () => {
    const trips = roundTrips([fill("SELL", 0.006, 54_361.3, 0), fill("BUY", 0.006, 52_249.1, 300, { realizedPnl: 0.006 * 2_112.2 })]);
    addFunding(trips, [{ symbol: "BTCUSDT", time: T0 + 240 * 60_000, income: -0.05 }, { symbol: "BTCUSDT", time: T0 + 999 * 60_000, income: 9 }]);
    expect(trips[0].funding).toBe(-0.05);
    const f = syncedFields(trips[0], 20);
    expect(f).toMatchObject({ side: "short", status: "win", externalId: `bn:BTCUSDT:${trips[0].firstFillId}` });
    expect(f.stop).toBeCloseTo(54_361.3 * 1.05, 4); // 20x liquidation distance
    const net = trips[0].realizedPnl - trips[0].commission + trips[0].funding;
    expect(tradeResult(f)!.pnlUSD).toBeCloseTo(net, 6);
    expect(tradeResult(f)!.r).toBeCloseTo(net / (0.006 * 54_361.3 / 20), 6); // R = ROI on margin
  });
});

describe("killzones", () => {
  test("by New York time", () => {
    expect(killzoneTag(Date.UTC(2026, 11, 5, 13, 30))).toBe("kz-ny-am"); // 08:30 EST
    expect(killzoneTag(Date.UTC(2026, 11, 5, 8))).toBe("kz-london"); // 03:00 EST
    expect(killzoneTag(Date.UTC(2026, 6, 5, 7))).toBe("kz-london"); // 03:00 EDT
    expect(killzoneTag(Date.UTC(2026, 11, 5, 17))).toBe("kz-none"); // 12:00 EST
  });
});

describe("sync", () => {
  function fakeReader(fills: BinanceFill[]) {
    const calls: string[] = [];
    const api: BinanceReader = {
      accountTrades: async (p) => {
        calls.push(`trades ${p.startTime ?? ""}-${p.endTime ?? ""} ${p.fromId ?? ""}`);
        return fills.filter((f) => (p.fromId ? f.id >= p.fromId : f.time >= p.startTime! && f.time <= p.endTime!)).map((f) => ({ ...f, price: String(f.price), qty: String(f.qty) }));
      },
      fundingIncome: async () => [],
      leverage: async () => 20,
      walletUSDT: async () => 165.97,
    };
    return { api, calls };
  }

  test("adds new positions, links an imported one, keeps what the trader wrote, and resumes", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "journal-sync-"));
    const imported = await saveTrade(dir, {
      symbol: "BTCUSDT", venue: "exchange-import", marketType: "perp", timeframe: "", side: "short",
      entryTime: T0 + 7 * 3_600_000 /* wrong time zone */, entry: 54_361.3, stop: 57_079.37, target: 51_643.24,
      accountUSD: 120, riskPct: 13, riskUSD: 16.3, feePct: 0.03, status: "win", exitPrice: 52_249.1, exitTime: T0 + 12 * 3_600_000,
      setup: "B-FVG-CONT", tags: ["imported"], notes: "my own words", rating: 4, emotion: "calm",
    }, null);
    if ("error" in imported) throw new Error(imported.error);

    const fills = [
      fill("SELL", 0.006, 54_361.3, 0),
      fill("BUY", 0.006, 52_249.1, 300, { realizedPnl: 12.67 }),
      fill("BUY", 0.004, 52_000, 400),
    ];
    const { api } = fakeReader(fills);
    const config = { symbols: ["BTCUSDT"], since: T0 - 86_400_000 };
    const first = await syncBinance(dir, api, config, T0 + 500 * 60_000);
    expect(first).toMatchObject({ fills: 3, added: 1, linked: 1, updated: 0, open: 1 });

    const trades = await readTrades(dir);
    const linked = trades.find((t) => t.id === imported.id)!;
    expect(linked).toMatchObject({ setup: "B-FVG-CONT", notes: "my own words", rating: 4, emotion: "calm", entryTime: T0, externalId: `bn:BTCUSDT:${fills[0].id}` });
    expect(linked.tags).toEqual(expect.arrayContaining(["imported", "binance"]));
    const open = trades.find((t) => t.id !== imported.id)!;
    expect(open).toMatchObject({ side: "long", status: "open", exitPrice: null, venue: "binance-futures", accountUSD: 165.97 });

    // The open long closes; the next sync reads from its opening fill and updates it, nothing doubles.
    fills.push(fill("SELL", 0.004, 52_600, 450, { realizedPnl: 2.4 }));
    const second = await syncBinance(dir, api, config, T0 + 600 * 60_000);
    expect(second).toMatchObject({ added: 0, linked: 0, updated: 1, open: 0 });
    const after = await readTrades(dir);
    expect(after).toHaveLength(2);
    expect(after.find((t) => t.id === open.id)).toMatchObject({ status: "win", exitPrice: 52_600 });

    // An edit in the page keeps the link.
    const edited = await saveTrade(dir, { ...after.find((t) => t.id === open.id)!, setup: "A-SWEEP-REV" }, null);
    if ("error" in edited) throw new Error(edited.error);
    expect(edited.externalId).toBe(`bn:BTCUSDT:${fills[2].id}`);
  });
});
