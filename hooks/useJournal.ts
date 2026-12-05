"use client";

import { useCallback, useEffect, useState } from "react";
import type { JournalTrade } from "@/lib/journal/types";

// ─── Hook: useJournal ────────────────────────────────────────────
// The saved trades (GET /api/journal) and saving / deleting them.

export interface JournalState {
  status: "loading" | "ready" | "unavailable" | "error";
  trades: JournalTrade[];
  error?: string;
}

/** A trade as the edit window sends it: the server sets id (for new ones), times and image. */
export type TradeInput = Omit<JournalTrade, "id" | "createdAt" | "updatedAt" | "image"> & { id?: string };

async function readJson(response: Response) {
  const body = (await response.json().catch(() => ({}))) as { available?: boolean; error?: string; trades?: JournalTrade[]; trade?: JournalTrade };
  if (!response.ok || body.error) throw new Error(body.error ?? `HTTP ${response.status}`);
  return body;
}

export function useJournal() {
  const [state, setState] = useState<JournalState>({ status: "loading", trades: [] });

  const load = useCallback(async () => {
    try {
      const body = await readJson(await fetch("/api/journal", { cache: "no-store" }));
      if (body.available === false) setState({ status: "unavailable", trades: [] });
      else setState({ status: "ready", trades: body.trades ?? [] });
    } catch (error) {
      setState((s) => ({ ...s, status: s.trades.length ? "ready" : "error", error: error instanceof Error ? error.message : String(error) }));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const save = useCallback(
    async (trade: TradeInput, image: string | null): Promise<JournalTrade> => {
      const body = await readJson(
        await fetch("/api/journal", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ trade, image }),
        })
      );
      if (body.available === false) throw new Error("The journal folder is not set up (ORDERFLOW_JOURNAL_DIR)");
      await load();
      return body.trade as JournalTrade;
    },
    [load]
  );

  const remove = useCallback(
    async (id: string) => {
      await readJson(await fetch(`/api/journal?id=${encodeURIComponent(id)}`, { method: "DELETE" }));
      await load();
    },
    [load]
  );

  return { ...state, reload: load, save, remove };
}

// ─── Hook: useBinanceSync ────────────────────────────────────────
// Sync from Binance futures (POST /api/journal/sync): on demand, and every
// minute while the page is visible. Does nothing when the server has no key.

export interface BinanceSyncState {
  configured: boolean | null;
  syncing: boolean;
  lastSync: number | null;
  message: string | null;
  error: string | null;
}

const SYNC_EVERY_MS = 60_000;

export function useBinanceSync(onSynced: () => void) {
  const [state, setState] = useState<BinanceSyncState>({ configured: null, syncing: false, lastSync: null, message: null, error: null });

  const sync = useCallback(async () => {
    setState((s) => ({ ...s, syncing: true }));
    try {
      const response = await fetch("/api/journal/sync", { method: "POST", cache: "no-store" });
      const body = (await response.json().catch(() => ({}))) as {
        configured?: boolean;
        error?: string;
        result?: { added: number; updated: number; linked: number; open: number; lastSync: number };
      };
      if (!body.configured) return setState((s) => ({ ...s, configured: false, syncing: false }));
      if (!response.ok || body.error || !body.result) throw new Error(body.error ?? `HTTP ${response.status}`);
      const r = body.result;
      const changed = r.added + r.updated + r.linked;
      setState({
        configured: true,
        syncing: false,
        lastSync: r.lastSync,
        error: null,
        message: changed ? `+${r.added} new · ${r.updated} updated · ${r.linked} linked` : r.open ? `${r.open} open` : "up to date",
      });
      if (changed) onSynced();
    } catch (error) {
      setState((s) => ({ ...s, syncing: false, error: error instanceof Error ? error.message : String(error) }));
    }
  }, [onSynced]);

  useEffect(() => {
    let stopped = false;
    void (async () => {
      const body = (await fetch("/api/journal/sync", { cache: "no-store" }).then((r) => r.json()).catch(() => ({}))) as { configured?: boolean; lastSync?: number | null };
      if (stopped) return;
      setState((s) => ({ ...s, configured: Boolean(body.configured), lastSync: body.lastSync ?? null }));
      if (body.configured) void sync();
    })();
    return () => {
      stopped = true;
    };
  }, [sync]);

  useEffect(() => {
    if (!state.configured) return;
    const timer = setInterval(() => {
      if (document.visibilityState === "visible") void sync();
    }, SYNC_EVERY_MS);
    return () => clearInterval(timer);
  }, [state.configured, sync]);

  return { ...state, sync };
}
