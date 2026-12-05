/**
 * @jest-environment node
 */
// ============================================================
// Trading journal: position arithmetic, results, and the server store.
// ============================================================

import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { checkTrade, deleteTrade, pngFromDataUrl, readImage, readTrades, saveTrade } from "@/lib/journal/store";
import { positionNumbers, positionProblem, summarizeJournal, tradeResult, type JournalTrade } from "@/lib/journal/types";

const base = {
  symbol: "BTCUSDT", venue: "all-perps", marketType: "perpetual", timeframe: "5m", side: "long" as const,
  entryTime: Date.UTC(2026, 11, 5, 10), entry: 59_475.8, stop: 59_137, target: 60_501.5,
  accountUSD: 10_000, riskPct: 1, riskUSD: 100, feePct: 0.05, status: "planned" as const,
  exitPrice: null, exitTime: null, setup: "OB", tags: ["OB", "Expansion"], notes: "", rating: null, emotion: "",
};
const PNG = "data:image/png;base64," + Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]).toString("base64");

describe("position", () => {
  test("size from the risk and the stop distance", () => {
    const n = positionNumbers(59_475.8, 59_137, 60_501.5, 100);
    expect(n.stopDistance).toBeCloseTo(338.8);
    expect(n.targetDistance).toBeCloseTo(1_025.7);
    expect(n.rr).toBeCloseTo(3.0274, 3);
    expect(n.qty).toBeCloseTo(100 / 338.8, 6);
    expect(n.rewardUSD).toBeCloseTo(n.rr * 100, 6);
  });

  test("prices must sit in order for the side", () => {
    expect(positionProblem("long", 100, 90, 120)).toBeNull();
    expect(positionProblem("long", 100, 110, 120)).toMatch(/long/);
    expect(positionProblem("short", 100, 110, 80)).toBeNull();
    expect(positionProblem("short", 100, 90, 80)).toMatch(/short/);
  });

  test("results net of fees, in money and R", () => {
    const qty = 100 / 338.8;
    const atTarget = tradeResult({ ...base, exitPrice: 60_501.5 })!;
    const fees = qty * (59_475.8 + 60_501.5) * 0.0005;
    expect(atTarget.feesUSD).toBeCloseTo(fees, 6);
    expect(atTarget.pnlUSD).toBeCloseTo(qty * 1_025.7 - fees, 6);
    expect(tradeResult({ ...base, exitPrice: 59_137, feePct: 0 })!.r).toBeCloseTo(-1, 6);
    expect(tradeResult({ ...base, side: "short", entry: 100, stop: 110, target: 80, riskUSD: 10, feePct: 0, exitPrice: 80 })!.r).toBeCloseTo(2, 6);
    expect(tradeResult(base)).toBeNull();
  });

  test("summary of closed trades", () => {
    const t = (exitPrice: number | null, status: JournalTrade["status"] = "win") =>
      ({ ...base, id: "x", createdAt: 0, updatedAt: 0, image: null, feePct: 0, exitPrice, status }) as JournalTrade;
    const s = summarizeJournal([t(60_501.5), t(59_137, "loss"), t(null, "open"), t(60_501.5, "cancelled")]);
    expect(s).toMatchObject({ trades: 4, closed: 2, wins: 1, losses: 1, winRate: 50 });
    expect(s.totalR).toBeCloseTo(3.0274 - 1, 3);
    expect(s.profitFactor).toBeCloseTo(3.0274, 3);
  });
});

describe("store", () => {
  test("checks what the page sends", () => {
    expect(checkTrade({ ...base, side: "up" })).toEqual({ error: "side must be long or short" });
    expect(checkTrade({ ...base, stop: 60_000 })).toEqual({ error: "A long needs stop < entry < target" });
    expect(checkTrade({ ...base, symbol: "BTC USDT<" })).toEqual({ error: "bad symbol" });
    expect(checkTrade({ ...base, rating: 9 })).toEqual({ error: "rating is 1 to 5" });
    const ok = checkTrade({ ...base, tags: ["OB", "OB", " ", "x".repeat(40)] });
    expect("trade" in ok && ok.trade.tags).toEqual(["OB", "x".repeat(24)]);
  });

  test("adds, updates, keeps the snapshot and deletes", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "journal-"));
    const first = await saveTrade(dir, base, pngFromDataUrl(PNG), 1_000);
    if ("error" in first) throw new Error(first.error);
    expect(first.image).toBe(`${first.id}.png`);
    expect(await readImage(dir, first.image!)).not.toBeNull();

    const updated = await saveTrade(dir, { ...base, id: first.id, status: "win", exitPrice: 60_501.5, exitTime: base.entryTime + 3_600_000 }, null, 2_000);
    if ("error" in updated) throw new Error(updated.error);
    expect(updated).toMatchObject({ id: first.id, createdAt: 1_000, updatedAt: 2_000, status: "win", image: first.image });
    // Two saves at once both land.
    await Promise.all([saveTrade(dir, base, null), saveTrade(dir, { ...base, side: "short", stop: 60_000, target: 58_000 }, null)]);
    expect(await readTrades(dir)).toHaveLength(3);
    expect(JSON.parse(readFileSync(path.join(dir, "trades.prev.json"), "utf8")).trades.length).toBeGreaterThan(0);

    expect(await deleteTrade(dir, first.id)).toBe(true);
    expect(await readImage(dir, first.image!)).toBeNull();
    expect(await deleteTrade(dir, "../trades")).toBe(false);
    expect(pngFromDataUrl("data:image/jpeg;base64,AAAA")).toBeNull();
  });
});
