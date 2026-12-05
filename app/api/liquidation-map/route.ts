// The exporter's archived minutes for the liquidation map (see lib/liqmap).
//
//   GET /api/liquidation-map?symbol=BTCUSDT[&days=10][&since=<ms>]
//   → LiqMapPayload: minutes from `days` ago (or after `since`), oldest first
//   → { available: false, reason }   when ORDERFLOW_ARCHIVE_DIR is not set or
//                                     the symbol has no archive
//
// Read-only. The folder comes from ORDERFLOW_ARCHIVE_DIR and the symbol is
// checked, so a request can never choose what it reads.

import { SYMBOL_PATTERN } from "@/lib/history/candleHistory";
import { archiveDir, DAY_MS, readFlowHistory, toPayload } from "@/lib/liqmap/archive";

const DEFAULT_DAYS = 10;
const MAX_DAYS = 30;
const NO_STORE = { "Cache-Control": "no-store" };

export async function GET(request: Request) {
  const params = new URL(request.url).searchParams;
  const dir = archiveDir();
  if (!dir) return Response.json({ available: false, reason: "no archive folder (ORDERFLOW_ARCHIVE_DIR)" }, { headers: NO_STORE });

  const symbol = params.get("symbol") ?? "";
  const daysParam = Number(params.get("days") ?? DEFAULT_DAYS);
  const sinceParam = params.get("since");
  const since = sinceParam === null ? null : Number(sinceParam);
  if (!SYMBOL_PATTERN.test(symbol) || !Number.isFinite(daysParam) || (since !== null && !Number.isFinite(since))) {
    return Response.json({ available: true, error: "Bad parameters" }, { status: 400, headers: NO_STORE });
  }
  const daysBack = Math.min(MAX_DAYS, Math.max(1, Math.floor(daysParam)));
  const from = since !== null ? since + 1 : Date.now() - daysBack * DAY_MS;

  try {
    const history = await readFlowHistory(dir, symbol, from);
    if (!history) return Response.json({ available: false, reason: `no archive for ${symbol}` }, { headers: NO_STORE });
    return Response.json(toPayload(symbol, history), { headers: NO_STORE });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error("[liquidation-map] read failed:", message);
    return Response.json({ available: true, error: message }, { status: 500, headers: NO_STORE });
  }
}
