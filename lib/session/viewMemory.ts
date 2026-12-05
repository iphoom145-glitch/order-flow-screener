// ============================================================
// VIEW MEMORY
// The last market view (symbol, venues, market, timeframe) in this browser,
// so a reload comes back to it instead of the default view, and the chart
// history the exporter recorded (lib/history) applies again.
// ============================================================

import type { StoreApi } from "zustand";
import { venueSupports } from "@/lib/adapters/capabilities";
import type { TerminalStore } from "@/lib/store/terminalStore";
import type { MarketType, Timeframe, Venue, VenueSelection } from "@/lib/types/market";

const KEY = "oft-last-view";
const TIMEFRAMES: readonly Timeframe[] = ["1m", "5m", "15m", "30m", "1h", "4h"];
const MARKETS: readonly MarketType[] = ["perpetual", "spot", "forex"];

export interface SavedView {
  symbol: string;
  venue: VenueSelection;
  selectedVenues: Venue[];
  marketType: MarketType;
  timeframe: Timeframe;
}

/** A saved view, or null when it does not check out (unknown venue, venue without that market, …). */
export function parseView(value: unknown): SavedView | null {
  if (!value || typeof value !== "object") return null;
  const v = value as Record<string, unknown>;
  if (typeof v.symbol !== "string" || !/^[A-Z0-9/_.-]{2,20}$/.test(v.symbol)) return null;
  if (!MARKETS.includes(v.marketType as MarketType) || !TIMEFRAMES.includes(v.timeframe as Timeframe)) return null;
  if (!Array.isArray(v.selectedVenues) || v.selectedVenues.length === 0) return null;
  const symbol = v.symbol;
  const marketType = v.marketType as MarketType;
  const venues = v.selectedVenues as unknown[];
  if (!venues.every((venue) => typeof venue === "string" && venueSupports(venue as Venue, symbol, marketType))) return null;
  const fits =
    v.venue === "all-perps"
      ? marketType === "perpetual"
      : v.venue === "all-spot"
        ? marketType === "spot"
        : venues.length === 1 && venues[0] === v.venue;
  if (!fits) return null;
  return { symbol, venue: v.venue as VenueSelection, selectedVenues: venues as Venue[], marketType, timeframe: v.timeframe as Timeframe };
}

export function loadView(): SavedView | null {
  try {
    const text = localStorage.getItem(KEY);
    return text ? parseView(JSON.parse(text)) : null;
  } catch {
    return null; // no storage (private mode, blocked) or a damaged entry
  }
}

export function saveView(view: SavedView): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(view));
  } catch {
    // Storage blocked: the view is just not remembered.
  }
}

/** Puts a saved view into the session store, before anything subscribed. */
export function applyView(store: StoreApi<TerminalStore>, view: SavedView): void {
  const aggregate = view.venue === "all-perps" || view.venue === "all-spot";
  store.setState({
    symbol: view.symbol,
    venue: view.venue,
    selectedVenues: [...view.selectedVenues],
    marketType: view.marketType,
    timeframe: view.timeframe,
    orderBookMode: aggregate ? "aggregated" : "single",
  });
}

/** True when `view` is what the store already shows. */
export function isCurrentView(view: SavedView, current: SavedView): boolean {
  return (
    view.symbol === current.symbol &&
    view.venue === current.venue &&
    view.marketType === current.marketType &&
    view.timeframe === current.timeframe &&
    view.selectedVenues.join(",") === current.selectedVenues.join(",")
  );
}
