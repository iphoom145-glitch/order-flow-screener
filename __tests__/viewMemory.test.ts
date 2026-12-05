/**
 * @jest-environment node
 */
// ============================================================
// The last market view is remembered in this browser, so a reload comes
// back to it (and the recorded chart history applies again).
// ============================================================

import { venuesForSelection } from "@/lib/adapters/capabilities";
import { applyView, isCurrentView, loadView, parseView, saveView, type SavedView } from "@/lib/session/viewMemory";
import { createTerminalStore } from "@/lib/store/terminalStore";

const allPerps: SavedView = {
  symbol: "BTCUSDT",
  venue: "all-perps",
  selectedVenues: venuesForSelection("all-perps", "perpetual", "BTCUSDT"),
  marketType: "perpetual",
  timeframe: "1m",
};

describe("saved view", () => {
  test("a view that checks out comes back as it was", () => {
    expect(parseView(JSON.parse(JSON.stringify(allPerps)))).toEqual(allPerps);
    const bybit: SavedView = { symbol: "BTCUSDT", venue: "bybit-futures", selectedVenues: ["bybit-futures"], marketType: "perpetual", timeframe: "5m" };
    expect(parseView(bybit)).toEqual(bybit);
  });

  test("anything that does not check out is ignored", () => {
    const bad: unknown[] = [
      null,
      "BTCUSDT",
      { ...allPerps, selectedVenues: ["nowhere-futures"] },
      { ...allPerps, selectedVenues: [] },
      { ...allPerps, marketType: "spot" }, // All perps is perpetual only
      { ...allPerps, timeframe: "2m" },
      { ...allPerps, symbol: "../../x" },
      { symbol: "BTCUSDT", venue: "okx-futures", selectedVenues: ["bybit-futures"], marketType: "perpetual", timeframe: "1m" },
    ];
    for (const value of bad) expect(parseView(value)).toBeNull();
  });

  test("it is stored in this browser, and a damaged or blocked storage is no view", () => {
    const items = new Map<string, string>();
    const storage = { getItem: (k: string) => items.get(k) ?? null, setItem: (k: string, v: string) => void items.set(k, v) };
    Object.defineProperty(globalThis, "localStorage", { value: storage, configurable: true });
    try {
      expect(loadView()).toBeNull();
      saveView(allPerps);
      expect(loadView()).toEqual(allPerps);
      items.set("oft-last-view", "{damaged");
      expect(loadView()).toBeNull();
      Object.defineProperty(globalThis, "localStorage", {
        value: { getItem: () => { throw new Error("blocked"); }, setItem: () => { throw new Error("blocked"); } },
        configurable: true,
      });
      expect(loadView()).toBeNull();
      expect(() => saveView(allPerps)).not.toThrow();
    } finally {
      delete (globalThis as { localStorage?: unknown }).localStorage;
    }
  });

  test("applying a view sets the session's market settings", () => {
    const store = createTerminalStore();
    expect(store.getState()).toMatchObject({ venue: "bybit-futures", timeframe: "5m", orderBookMode: "single" });
    applyView(store, allPerps);
    const s = store.getState();
    expect(s).toMatchObject({ symbol: "BTCUSDT", venue: "all-perps", marketType: "perpetual", timeframe: "1m", orderBookMode: "aggregated" });
    expect(s.selectedVenues).toEqual(allPerps.selectedVenues);
    expect(isCurrentView(allPerps, { symbol: s.symbol, venue: s.venue, selectedVenues: s.selectedVenues, marketType: s.marketType, timeframe: s.timeframe })).toBe(true);
    expect(isCurrentView({ ...allPerps, timeframe: "5m" }, allPerps)).toBe(false);
  });
});
