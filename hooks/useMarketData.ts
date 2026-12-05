"use client";

import { useEffect, useRef } from "react";
import { useMarketSession, useSessionStore } from "@/lib/session/SessionContext";
import { applyView, isCurrentView, loadView, saveView } from "@/lib/session/viewMemory";

// ─── Hook: useMarketData ─────────────────────────────────────────
// Subscribes to live exchange data whenever symbol/venue/timeframe changes.
// Handles cleanup on unmount or setting change. The view is remembered in
// this browser, so a reload comes back to it (see lib/session/viewMemory).

export function useMarketData() {
  const symbol = useSessionStore((s) => s.symbol);
  const venue = useSessionStore((s) => s.venue);
  const marketType = useSessionStore((s) => s.marketType);
  const timeframe = useSessionStore((s) => s.timeframe);
  const tickSize = useSessionStore((s) => s.tickSize);
  const imbalanceThreshold = useSessionStore((s) => s.imbalanceThreshold);
  const selectedVenues = useSessionStore((s) => s.selectedVenues);
  const session = useMarketSession();
  const restored = useRef(false);

  useEffect(() => {
    if (!restored.current) {
      // First run after mount: come back to the last view. Applying it
      // re-renders, and this effect then subscribes to that view once.
      restored.current = true;
      const saved = loadView();
      if (saved && !isCurrentView(saved, { symbol, venue, selectedVenues, marketType, timeframe })) {
        applyView(session.store, saved);
        return;
      }
    }
    session.manager.subscribe(
      venue,
      symbol,
      marketType,
      timeframe,
      tickSize,
      imbalanceThreshold,
      selectedVenues
    );
    if (!session.manager.isReplaying) saveView({ symbol, venue, selectedVenues, marketType, timeframe });

    return () => {
      // Don't disconnect on every re-render; manager handles de-duplication
    };
  }, [session, symbol, venue, marketType, timeframe, tickSize, imbalanceThreshold, selectedVenues]);
}
