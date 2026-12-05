"use client";

// ─── Hook: useKlineBars ──────────────────────────────────────────
// Earlier candles for the journal chart from the venue's REST candles
// (GET /api/klines; see lib/klines), so a view the exporter does not record,
// such as one venue, shows its history at once instead of only the candles
// since it was picked. One venue stands for a set (Binance when it is in
// it). Asked again whenever the view changes (the live candles start over
// then), when the tab shows again (a hidden tab pauses the live feed) and
// every 5 minutes (a dropped feed leaves gaps too).

import { useEffect, useMemo, useState } from "react";
import { useSessionStore } from "@/lib/session/SessionContext";
import { venuesForSelection } from "@/lib/adapters/capabilities";
import { klineSource, unionBars } from "@/lib/klines/merge";
import type { KlineBar, KlineVenue } from "@/lib/klines/types";
import { MAX_CANDLES } from "@/lib/store/terminalStore";

export interface KlineHistory {
  /** The venue the candles come from; null when the view has none (FX, venues without REST candles here). */
  source: KlineVenue | null;
  /** Oldest first; empty until the first answer. */
  bars: KlineBar[];
  /** Server time of the latest answer: candles that ended before it are final. */
  fetchedAt: number;
  /** The source is the view's only venue, so its finished candles can stand in for the page's own. */
  sameVenue: boolean;
}

/** Loads of one view are joined; this many candles are kept at most. */
const KEEP = MAX_CANDLES * 4;
/** When the tab shows again, let the feed resume first. */
const RESUME_DELAY_MS = 1_000;
const REFRESH_MS = 5 * 60_000;
const NO_BARS: KlineBar[] = [];

export function useKlineBars(): KlineHistory {
  const symbol = useSessionStore((s) => s.symbol);
  const venue = useSessionStore((s) => s.venue);
  const selectedVenues = useSessionStore((s) => s.selectedVenues);
  const marketType = useSessionStore((s) => s.marketType);
  const timeframe = useSessionStore((s) => s.timeframe);

  // The venues the live feed uses for this view (as MarketDataManager.subscribe resolves them).
  const venues = useMemo(
    () => (selectedVenues.length ? selectedVenues : venuesForSelection(venue, marketType, symbol)),
    [selectedVenues, venue, marketType, symbol]
  );
  const source = klineSource(venues, marketType);
  const sameVenue = venues.length === 1 && venues[0] === source;
  // The candles asked for; loads of one key are joined and stay shown while the next one is on its way.
  const key = source ? `${source}|${symbol}|${timeframe}` : "";
  // Another set of venues with the same source still restarts the live candles: ask again.
  const viewKey = `${key}|${venues.join(",")}`;
  const [loaded, setLoaded] = useState<{ key: string; bars: KlineBar[]; fetchedAt: number } | null>(null);

  useEffect(() => {
    if (!source) return;
    let stopped = false;
    let request: AbortController | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const load = async () => {
      request?.abort();
      const controller = new AbortController();
      request = controller;
      try {
        const params = new URLSearchParams({ venue: source, symbol, timeframe, limit: String(MAX_CANDLES) });
        const response = await fetch(`/api/klines?${params}`, { cache: "no-store", signal: controller.signal });
        if (!response.ok) return;
        const body = (await response.json()) as { available?: boolean; bars?: KlineBar[]; now?: number };
        if (stopped || !body.available || !Array.isArray(body.bars)) return;
        const bars = body.bars;
        const fetchedAt = typeof body.now === "number" ? body.now : Date.now();
        setLoaded((prev) => ({ key, bars: prev && prev.key === key ? unionBars(prev.bars, bars, KEEP) : bars, fetchedAt }));
      } catch {
        // Offline, or replaced by a newer request: the next view change or tab show asks again.
      }
    };

    void load();
    const onVisibility = () => {
      if (document.hidden) return;
      clearTimeout(timer);
      timer = setTimeout(() => void load(), RESUME_DELAY_MS);
    };
    document.addEventListener("visibilitychange", onVisibility);
    const refresh = setInterval(() => {
      if (!document.hidden) void load();
    }, REFRESH_MS);
    return () => {
      stopped = true;
      request?.abort();
      clearTimeout(timer);
      clearInterval(refresh);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [viewKey, key, source, symbol, timeframe]);

  return useMemo(() => {
    const current = loaded && loaded.key === key ? loaded : null;
    return { source, bars: current ? current.bars : NO_BARS, fetchedAt: current ? current.fetchedAt : 0, sameVenue };
  }, [loaded, key, source, sameVenue]);
}
