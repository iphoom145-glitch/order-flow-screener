"use client";

// ─── Hook: useCandleHistory ──────────────────────────────────────
// Fills the chart with finished candles that the headless exporter recorded
// (GET /api/chart-history; see lib/history), so a reload, a hidden tab or a
// closed browser no longer empties it. Only the view the exporter records
// gets any (BTCUSDT on all perpetual venues); the open candle keeps being
// built from live prints.

import { useEffect } from "react";
import { useMarketSession } from "@/lib/session/SessionContext";
import { decodeCandle, venueSetKey, type HistoryCandle } from "@/lib/history/candleHistory";
import { MAX_CANDLES } from "@/lib/store/terminalStore";
import type { HistoryView, RecordedCandle } from "@/lib/managers/marketDataManager";
import type { FootprintCandle } from "@/lib/types/market";

/** After a candle closes, give the exporter time to write it (10 s after the close), then fetch the last few. */
const REFRESH_DELAY_MS = 20_000;
const REFRESH_LIMIT = 3;
/** When the tab shows again, let the stale open candle close first. */
const RESUME_DELAY_MS = 3_000;
/** Slow venues' prints arrive late: recorded minutes join the open candle only if they ended this long before its first live print. */
const LATE_MARGIN_MS = 10_000;

const viewKey = (view: HistoryView): string =>
  [view.symbol, view.venue, venueSetKey(view.venues), view.marketType, view.timeframe, view.tick, view.firstTradeAt].join("|");

export function useCandleHistory(): void {
  const session = useMarketSession();

  useEffect(() => {
    const { manager, store } = session;
    let stopped = false;
    let unavailable = false; // no recorder behind this server: stop asking
    let loadedKey = "";
    let newestClosed = 0;
    const requests = new Set<AbortController>();
    const timers = new Set<ReturnType<typeof setTimeout>>();

    const later = (ms: number, run: () => void) => {
      const timer = setTimeout(() => {
        timers.delete(timer);
        run();
      }, ms);
      timers.add(timer);
    };

    async function sync(limit: number, withOpen: boolean): Promise<void> {
      const view = manager.historyView();
      if (stopped || unavailable || !view || view.marketType === "forex") return;
      const params = new URLSearchParams({
        symbol: view.symbol,
        venues: venueSetKey(view.venues),
        tick: String(view.tick),
        timeframe: view.timeframe,
        limit: String(limit),
      });
      if (withOpen) params.set("openBefore", String(view.firstTradeAt - LATE_MARGIN_MS));
      const request = new AbortController();
      requests.add(request);
      try {
        const response = await fetch(`/api/chart-history?${params}`, { cache: "no-store", signal: request.signal });
        if (response.status === 404) {
          unavailable = true;
          return;
        }
        if (!response.ok) return;
        const body = (await response.json()) as { available?: boolean; candles?: HistoryCandle[] };
        if (!body.available) {
          unavailable = true;
          return;
        }
        if (stopped) return;
        const threshold = store.getState().imbalanceThreshold;
        const closed: RecordedCandle[] = [];
        let open: FootprintCandle | null = null;
        for (const record of body.candles ?? []) {
          const candle = decodeCandle(record, view.timeframe, threshold);
          if (record.open) open = candle;
          else closed.push({ candle, full: record.full });
        }
        manager.applyHistory(view, closed, withOpen ? open : null);
      } catch {
        // Offline or aborted: the next close tries again.
      } finally {
        requests.delete(request);
      }
    }

    // Load once a view is live (its first print set the price step); after
    // every close, fetch the last few candles, so a recorded copy replaces
    // a candle the page saw only in part (its first one, or one it missed
    // while hidden).
    const unsubscribe = store.subscribe((state) => {
      const view = manager.historyView();
      if (!view) {
        loadedKey = "";
        return;
      }
      const newest = state.candles[state.candles.length - 1]?.openTime ?? 0;
      const key = viewKey(view);
      if (key !== loadedKey) {
        loadedKey = key;
        newestClosed = newest;
        void sync(MAX_CANDLES, true);
        return;
      }
      if (newest > newestClosed) {
        newestClosed = newest;
        later(REFRESH_DELAY_MS, () => void sync(REFRESH_LIMIT, false));
      }
    });

    // A hidden tab pauses the feed; fill what it missed when it shows again.
    const onVisibility = () => {
      if (!document.hidden) later(RESUME_DELAY_MS, () => void sync(MAX_CANDLES, false));
    };
    document.addEventListener("visibilitychange", onVisibility);

    return () => {
      stopped = true;
      unsubscribe();
      document.removeEventListener("visibilitychange", onVisibility);
      for (const timer of timers) clearTimeout(timer);
      for (const request of requests) request.abort();
    };
  }, [session]);
}
