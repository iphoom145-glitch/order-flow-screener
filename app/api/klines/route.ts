// One venue's earlier candles from its public REST API (see lib/klines):
//
//   GET /api/klines?venue=binance-futures&symbol=BTCUSDT&timeframe=5m&limit=500
//     → { available: true, venue, symbol, instrument, timeframe, now, bars: [{ t, o, h, l, c }] }
//        oldest first, the forming candle last; `now` is when the venue was asked
//     → { available: false, reason }   a venue without REST candles here, or a stock it does not list
//     → 400 { error }   bad parameters;   502 { error }   the venue failed or did not answer
//
// The server asks, not the browser: Deribit, Kraken and KuCoin send no CORS
// header. An answer is reused for 10 s, so tabs and refreshes do not add up.

import { isTimeframe } from "@/lib/history/candleHistory";
import { fetchKlines, klineInstrument } from "@/lib/klines/rest";
import { isKlineVenue, MAX_KLINES, type KlineBar } from "@/lib/klines/types";

const NO_STORE = { "Cache-Control": "no-store" };
const SYMBOL = /^[A-Za-z0-9:._/-]{1,40}$/;
const DEFAULT_LIMIT = 500;
const REUSE_MS = 10_000;
const MAX_ENTRIES = 64;

const answers = new Map<string, { at: number; result: Promise<{ instrument: string; bars: KlineBar[] }> }>();

const fail = (status: number, error: string) => Response.json({ error }, { status, headers: NO_STORE });

export async function GET(request: Request) {
  // Read the request first: a GET handler that returns before touching it is
  // prerendered at build time (see app/api/journal/image).
  const params = new URL(request.url).searchParams;
  const venue = params.get("venue") ?? "";
  const symbol = (params.get("symbol") ?? "").trim();
  const timeframe = params.get("timeframe");
  const requested = Math.floor(Number(params.get("limit") ?? DEFAULT_LIMIT));
  const limit = Number.isFinite(requested) ? Math.min(MAX_KLINES, Math.max(1, requested)) : DEFAULT_LIMIT;

  if (!SYMBOL.test(symbol)) return fail(400, "bad symbol");
  if (!isTimeframe(timeframe)) return fail(400, "bad timeframe");
  if (!isKlineVenue(venue)) return Response.json({ available: false, reason: `no REST candles for ${venue || "no venue"}` }, { headers: NO_STORE });
  if (!klineInstrument(venue, symbol)) return Response.json({ available: false, reason: `${venue} does not list ${symbol}` }, { headers: NO_STORE });

  const key = [venue, symbol, timeframe, limit].join("|");
  const now = Date.now();
  let entry = answers.get(key);
  if (!entry || now - entry.at > REUSE_MS) {
    const fresh = { at: now, result: fetchKlines(venue, symbol, timeframe, limit, { now }) };
    // A failure is not kept: the next request asks again.
    fresh.result.catch(() => {
      if (answers.get(key) === fresh) answers.delete(key);
    });
    answers.delete(key);
    answers.set(key, fresh);
    while (answers.size > MAX_ENTRIES) answers.delete(answers.keys().next().value as string);
    entry = fresh;
  }

  try {
    const { instrument, bars } = await entry.result;
    return Response.json({ available: true, venue, symbol, instrument, timeframe, now: entry.at, bars }, { headers: NO_STORE });
  } catch (error) {
    return fail(502, error instanceof Error ? error.message : String(error));
  }
}
