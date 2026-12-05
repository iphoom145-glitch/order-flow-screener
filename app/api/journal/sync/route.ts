// Journal sync from Binance USDⓈ-M futures (see lib/journal/binanceSync.ts).
//
//   GET  /api/journal/sync  → { configured, lastSync }
//   POST /api/journal/sync  → { configured: true, result }   reads fills and merges them into the journal
//   → { configured: false }  when the journal folder or the read-only key is not set
//
// The key stays on the server; the page only learns whether one is set.

import { binanceConfigured, readSyncState, syncBinance } from "@/lib/journal/binanceSync";
import { journalDir } from "@/lib/journal/store";

const NO_STORE = { "Cache-Control": "no-store" };

export async function GET() {
  const dir = journalDir();
  if (!dir || !binanceConfigured()) return Response.json({ configured: false }, { headers: NO_STORE });
  const state = await readSyncState(dir);
  return Response.json({ configured: true, lastSync: state.lastSync }, { headers: NO_STORE });
}

export async function POST() {
  const dir = journalDir();
  if (!dir || !binanceConfigured()) return Response.json({ configured: false }, { headers: NO_STORE });
  try {
    const result = await syncBinance(dir);
    return Response.json({ configured: true, result }, { headers: NO_STORE });
  } catch (error) {
    // Only code and message: the SDK's error also carries the request (headers, signed URL).
    const e = (error ?? {}) as { code?: unknown; message?: unknown };
    const message = [e.code, typeof e.message === "string" ? e.message : error instanceof Error ? error.message : "sync failed"].filter((x) => x != null).join(" ").slice(0, 300);
    return Response.json({ configured: true, error: message }, { status: 502, headers: NO_STORE });
  }
}
