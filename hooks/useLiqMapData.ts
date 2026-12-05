"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { eventsFromPayload, minutesFromPayload, type LiqEvent, type LiqMapPayload, type LiqMinute } from "@/lib/liqmap/types";

// ─── Hook: useLiqMapData ─────────────────────────────────────────
// The exporter's archived minutes for the liquidation map: the last DAYS
// days once, then each new minute shortly after the exporter writes it
// (15 s after the minute closes). Polls only while the map is shown.

const DAYS = 10;
const DAY_MS = 86_400_000;
const AFTER_MINUTE_MS = 25_000;
const RETRY_MS = 30_000;

export interface LiqMapData {
  status: "loading" | "ready" | "unavailable" | "error";
  reason?: string;
  minutes: LiqMinute[];
  events: LiqEvent[];
  /** When the last request came back. */
  fetchedAt: number;
}

const EMPTY: LiqMapData = { status: "loading", minutes: [], events: [], fetchedAt: 0 };

const eventKey = (e: LiqEvent) => `${e.t}|${e.venue}|${e.side}|${e.price}|${e.usd}`;

/** The data after a response: new minutes and events merged in, older than DAYS dropped. */
export function mergeLiqMapData(current: LiqMapData, payload: LiqMapPayload, now = Date.now()): LiqMapData {
  if (!payload.available) return { ...EMPTY, status: "unavailable", reason: payload.reason, fetchedAt: now };
  const fresh = payload.minutes ? minutesFromPayload(payload.minutes) : [];
  const events = payload.events ? eventsFromPayload(payload.events) : [];
  if (!fresh.length && !events.length && current.status === "ready") return { ...current, fetchedAt: now };
  const cutoff = (fresh.at(-1)?.t ?? current.minutes.at(-1)?.t ?? now) - DAYS * DAY_MS;
  const byT = new Map<number, LiqMinute>();
  for (const m of current.minutes) if (m.t >= cutoff) byT.set(m.t, m);
  for (const m of fresh) byT.set(m.t, m);
  const seen = new Set(current.events.map(eventKey));
  const merged = current.events.filter((e) => e.t >= cutoff);
  for (const e of events) if (!seen.has(eventKey(e))) merged.push(e);
  return {
    status: "ready",
    minutes: [...byT.values()].sort((a, b) => a.t - b.t),
    events: merged,
    fetchedAt: now,
  };
}

export function useLiqMapData(symbol: string): { data: LiqMapData; refresh: () => void } {
  const [data, setData] = useState<LiqMapData>(EMPTY);
  const dataRef = useRef<LiqMapData>(EMPTY);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const inFlight = useRef(false);
  const loadRef = useRef<() => void>(() => {});

  const load = useCallback(async () => {
    if (inFlight.current) return;
    inFlight.current = true;
    if (timer.current) clearTimeout(timer.current);
    const current = dataRef.current;
    const last = current.minutes.at(-1)?.t;
    const query = last !== undefined ? `since=${last}` : `days=${DAYS}`;
    let next = current;
    let delay = RETRY_MS;
    try {
      const response = await fetch(`/api/liquidation-map?symbol=${encodeURIComponent(symbol)}&${query}`, { cache: "no-store" });
      const payload = (await response.json()) as LiqMapPayload & { error?: string };
      if (!response.ok || payload.error) {
        next = { ...current, status: current.minutes.length ? "ready" : "error", reason: payload.error ?? `HTTP ${response.status}`, fetchedAt: Date.now() };
      } else {
        next = mergeLiqMapData(current, payload);
        const now = Date.now();
        delay = payload.available
          ? Math.max(5_000, Math.ceil((now - AFTER_MINUTE_MS) / 60_000) * 60_000 + AFTER_MINUTE_MS - now)
          : 5 * 60_000;
      }
    } catch (error) {
      next = { ...current, status: current.minutes.length ? "ready" : "error", reason: error instanceof Error ? error.message : String(error), fetchedAt: Date.now() };
    } finally {
      inFlight.current = false;
    }
    dataRef.current = next;
    setData(next);
    timer.current = setTimeout(() => loadRef.current(), delay);
  }, [symbol]);

  useEffect(() => {
    loadRef.current = () => void load();
    dataRef.current = EMPTY;
    void load();
    const onVisible = () => {
      if (document.visibilityState === "visible") void load();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      document.removeEventListener("visibilitychange", onVisible);
      loadRef.current = () => {};
      if (timer.current) clearTimeout(timer.current);
    };
  }, [load]);

  return { data, refresh: () => void load() };
}
