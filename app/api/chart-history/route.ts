// Finished footprint candles that the headless exporter recorded, so the
// chart can show them again after a reload (see lib/history).
//
//   GET /api/chart-history?symbol=BTCUSDT&venues=<key>&tick=10&timeframe=5m&limit=500[&openBefore=<ms>]
//   → { available: true, timeframe, candles: HistoryCandle[] }   oldest first
//   → { available: false }   when ORDERFLOW_CHART_DIR is not set
//
// Read-only. The folder comes from ORDERFLOW_CHART_DIR and the file names
// from checked parameters, so a request can never choose what it reads.

import { chartDir, DAY_MS, readMinutes, retentionDays } from "@/lib/history/candleArchive";
import {
  buildCandles,
  isTimeframe,
  streamName,
  SYMBOL_PATTERN,
  timeframeMs,
  VENUES_KEY_PATTERN,
} from "@/lib/history/candleHistory";

const DEFAULT_LIMIT = 500;
const MAX_LIMIT = 2_000;
const NO_STORE = { "Cache-Control": "no-store" };

export async function GET(request: Request) {
  const params = new URL(request.url).searchParams;
  const dir = chartDir();
  if (!dir) return Response.json({ available: false }, { headers: NO_STORE });

  const symbol = params.get("symbol") ?? "";
  const venues = params.get("venues") ?? "";
  const tick = Number(params.get("tick"));
  const timeframe = params.get("timeframe");
  const requested = Math.floor(Number(params.get("limit") ?? DEFAULT_LIMIT));
  const limit = Number.isFinite(requested) ? Math.min(MAX_LIMIT, Math.max(1, requested)) : DEFAULT_LIMIT;
  const openBeforeParam = params.get("openBefore");
  const openBefore = openBeforeParam === null ? null : Number(openBeforeParam);
  if (
    !SYMBOL_PATTERN.test(symbol) ||
    !VENUES_KEY_PATTERN.test(venues) ||
    !(tick >= 1e-6 && tick <= 1e6) ||
    !isTimeframe(timeframe) ||
    (openBefore !== null && !Number.isFinite(openBefore))
  ) {
    return Response.json({ available: true, error: "Bad parameters" }, { status: 400, headers: NO_STORE });
  }

  const now = Date.now();
  const span = timeframeMs(timeframe);
  const from = Math.max(now - retentionDays() * DAY_MS, Math.floor(now / span) * span - limit * span);
  try {
    const minutes = await readMinutes(dir, streamName(symbol, venues, tick), from, now);
    const candles = buildCandles(minutes, timeframe, now, openBefore ?? now).slice(-(limit + 1));
    return Response.json({ available: true, timeframe, candles }, { headers: NO_STORE });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error("[chart-history] read failed:", message);
    return Response.json({ available: true, error: message }, { status: 500, headers: NO_STORE });
  }
}
