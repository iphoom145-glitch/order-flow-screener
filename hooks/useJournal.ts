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
