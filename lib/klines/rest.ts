// ============================================================
// REST CANDLES — one venue's own OHLC history from its public API
// The live feed builds candles only from the prints it receives, so a view
// the exporter does not record (lib/history covers BTCUSDT on all perps)
// starts with nothing before the moment it was picked. Every venue here
// publishes its candles. GET /api/klines asks from the server: Deribit,
// Kraken and KuCoin send no CORS header, so a browser may not read them.
// ============================================================

import { isStockSymbol, stockNativeSymbol } from "@/lib/config/stocks";
import { timeframeMs } from "@/lib/history/candleHistory";
import type { Timeframe } from "@/lib/types/market";
import { MAX_KLINES, type KlineBar, type KlineVenue } from "./types";

export class KlineError extends Error {}

/**
 * The venue's own instrument id for an app symbol, by the same rules as its
 * live adapter in lib/adapters (__tests__/klines.test.ts holds them equal).
 * Null when a stock is not listed on that venue.
 */
export function klineInstrument(venue: KlineVenue, requested: string): string | null {
  let symbol = requested;
  if (isStockSymbol(requested)) {
    const native = stockNativeSymbol(venue, requested);
    if (!native) return null;
    symbol = native;
  }
  const s = symbol.toUpperCase();
  switch (venue) {
    case "binance-futures":
    case "binance-spot":
    case "bybit-futures":
    case "bybit-spot":
      return s;
    case "bitget-futures":
      return s.replace("_UMCBL", "");
    case "okx-futures":
    case "okx-spot": {
      if (s.includes("-")) return s;
      const base = s.replace("USDT", "").replace("USD", "");
      return venue === "okx-futures" ? `${base}-USDT-SWAP` : `${base}-USDT`;
    }
    case "hyperliquid": {
      const dex = symbol.indexOf(":");
      if (dex > 0) return `${symbol.slice(0, dex).toLowerCase()}:${symbol.slice(dex + 1).toUpperCase()}`;
      return s.endsWith("USDT") ? s.replace("USDT", "") : s;
    }
    case "deribit":
      return `${s.replace("USDT", "").replace("USD", "")}-PERPETUAL`;
    case "gate-futures":
      return s.includes("_") ? s : `${s.replace(/USDT$/, "")}_USDT`;
    case "kucoin-futures": {
      if (s.endsWith("USDTM")) return s;
      const base = s.replace(/-?USDTM?$/, "");
      return `${base === "BTC" ? "XBT" : base}USDTM`;
    }
    case "kraken-futures": {
      if (s.includes("/") || s.startsWith("PF_")) return s;
      const base = s.replace(/USDT?$/, "");
      return `PF_${base === "BTC" ? "XBT" : base}USD`;
    }
    case "htx-futures":
      return `${s.replace(/-?USDT$/, "")}-USDT`;
  }
}

// ─── Timeframes in each venue's words ─────────────────────────────
const MINUTES: Record<Timeframe, number> = { "1m": 1, "5m": 5, "15m": 15, "30m": 30, "1h": 60, "4h": 240 };
const CAPITAL_H: Record<Timeframe, string> = { "1m": "1m", "5m": "5m", "15m": "15m", "30m": "30m", "1h": "1H", "4h": "4H" };
const HTX_PERIOD: Record<Timeframe, string> = { "1m": "1min", "5m": "5min", "15m": "15min", "30m": "30min", "1h": "60min", "4h": "4hour" };

// ─── Answers → candles ─────────────────────────────────────────────
const num = (value: unknown): number => (typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN);

function bar(t: unknown, o: unknown, h: unknown, l: unknown, c: unknown): KlineBar | null {
  const candle = { t: num(t), o: num(o), h: num(h), l: num(l), c: num(c) };
  return candle.t > 0 && Number.isFinite(candle.o) && Number.isFinite(candle.h) && Number.isFinite(candle.l) && Number.isFinite(candle.c) ? candle : null;
}

const rows = (value: unknown): unknown[][] => (Array.isArray(value) ? value.filter(Array.isArray) : []);
const objects = (value: unknown): Record<string, unknown>[] =>
  Array.isArray(value) ? value.filter((v): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v)) : [];
const field = (value: unknown, key: string): unknown => (value && typeof value === "object" ? (value as Record<string, unknown>)[key] : undefined);

/** [open time, open, high, low, close, …] rows. */
const fromRows = (list: unknown[][]) => list.map((r) => bar(r[0], r[1], r[2], r[3], r[4]));

function failed(venue: KlineVenue, detail: unknown): never {
  throw new KlineError(`${venue}: ${typeof detail === "string" && detail ? detail : JSON.stringify(detail).slice(0, 160)}`);
}

/**
 * One answer of `venue`'s candle endpoint as candles, in the order it came
 * (fetchKlines sorts). Throws KlineError when the venue reports an error.
 */
export function parseKlines(venue: KlineVenue, body: unknown): KlineBar[] {
  let list: (KlineBar | null)[];
  switch (venue) {
    case "binance-futures":
    case "binance-spot":
      if (!Array.isArray(body)) failed(venue, field(body, "msg") ?? body);
      list = fromRows(rows(body));
      break;
    case "bybit-futures":
    case "bybit-spot":
      if (field(body, "retCode") !== 0) failed(venue, field(body, "retMsg") ?? body);
      list = fromRows(rows(field(field(body, "result"), "list")));
      break;
    case "okx-futures":
    case "okx-spot":
      if (field(body, "code") !== "0") failed(venue, field(body, "msg") ?? body);
      list = fromRows(rows(field(body, "data")));
      break;
    case "bitget-futures":
      if (field(body, "code") !== "00000") failed(venue, field(body, "msg") ?? body);
      list = fromRows(rows(field(body, "data")));
      break;
    case "kucoin-futures":
      if (field(body, "code") !== "200000") failed(venue, field(body, "msg") ?? body);
      list = fromRows(rows(field(body, "data")));
      break;
    case "hyperliquid":
      if (!Array.isArray(body)) failed(venue, body);
      list = objects(body).map((k) => bar(k.t, k.o, k.h, k.l, k.c));
      break;
    case "gate-futures":
      if (!Array.isArray(body)) failed(venue, field(body, "message") ?? body);
      list = objects(body).map((k) => bar(num(k.t) * 1000, k.o, k.h, k.l, k.c));
      break;
    case "htx-futures":
      if (field(body, "status") !== "ok") failed(venue, field(body, "err-msg") ?? body);
      list = objects(field(body, "data")).map((k) => bar(num(k.id) * 1000, k.open, k.high, k.low, k.close));
      break;
    case "kraken-futures":
      if (!Array.isArray(field(body, "candles"))) failed(venue, field(body, "error") ?? body);
      list = objects(field(body, "candles")).map((k) => bar(k.time, k.open, k.high, k.low, k.close));
      break;
    case "deribit": {
      const result = field(body, "result");
      if (!result) failed(venue, field(field(body, "error"), "message") ?? body);
      if (field(result, "status") === "no_data") return [];
      const column = (key: string): unknown[] => {
        const values = field(result, key);
        return Array.isArray(values) ? values : [];
      };
      const [ticks, open, high, low, close] = ["ticks", "open", "high", "low", "close"].map(column);
      list = ticks.map((t, i) => bar(t, open[i], high[i], low[i], close[i]));
      break;
    }
  }
  return list.filter((b): b is KlineBar => b !== null);
}

// ─── Fetching ──────────────────────────────────────────────────────
type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export interface KlineOptions {
  fetch?: FetchLike;
  /** Defaults to Date.now(). */
  now?: number;
  /** Per request; defaults to 8 s. */
  timeoutMs?: number;
}

/** OKX answers at most 300 candles a request, KuCoin 200: they are read in pages. */
const OKX_PAGE = 300;
const KUCOIN_WINDOW = 200;
const MAX_PAGES = 5;

/**
 * The latest `limit` candles of `symbol` on `venue` (at most MAX_KLINES),
 * oldest first; the last one is still forming. Throws KlineError when the
 * venue fails or does not answer in time.
 */
export async function fetchKlines(
  venue: KlineVenue,
  symbol: string,
  timeframe: Timeframe,
  limit: number,
  options: KlineOptions = {}
): Promise<{ instrument: string; bars: KlineBar[] }> {
  const instrument = klineInstrument(venue, symbol);
  if (!instrument) throw new KlineError(`${venue} does not list ${symbol}`);
  const doFetch: FetchLike = options.fetch ?? ((url, init) => fetch(url, init));
  const timeoutMs = options.timeoutMs ?? 8_000;
  const now = options.now ?? Date.now();
  const n = Math.max(1, Math.min(MAX_KLINES, Math.floor(limit) || 1));
  const tfMs = timeframeMs(timeframe);
  const last = Math.floor(now / tfMs) * tfMs; // the forming candle
  const first = last - (n - 1) * tfMs;
  const id = encodeURIComponent(instrument);

  const get = async (url: string, init?: RequestInit): Promise<KlineBar[]> => {
    let response: Response;
    try {
      response = await doFetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
    } catch (error) {
      throw new KlineError(`${venue}: ${error instanceof Error ? error.message : String(error)}`);
    }
    let body: unknown = null;
    try {
      body = await response.json();
    } catch {
      // not JSON: reported below
    }
    if (body === null) throw new KlineError(`${venue} answered ${response.status} without JSON`);
    const candles = parseKlines(venue, body); // an error body throws with the venue's own message
    if (!response.ok) throw new KlineError(`${venue} answered ${response.status}`);
    return candles;
  };

  let bars: KlineBar[];
  switch (venue) {
    case "binance-futures":
      bars = await get(`https://fapi.binance.com/fapi/v1/klines?symbol=${id}&interval=${timeframe}&limit=${n}`);
      break;
    case "binance-spot":
      bars = await get(`https://api.binance.com/api/v3/klines?symbol=${id}&interval=${timeframe}&limit=${n}`);
      break;
    case "bybit-futures":
    case "bybit-spot": {
      const category = venue === "bybit-futures" ? "linear" : "spot";
      bars = await get(`https://api.bybit.com/v5/market/kline?category=${category}&symbol=${id}&interval=${MINUTES[timeframe]}&limit=${n}`);
      break;
    }
    case "okx-futures":
    case "okx-spot": {
      // Newest first; `after` asks for candles older than a time.
      bars = [];
      let after = "";
      for (let page = 0; page < MAX_PAGES && bars.length < n; page++) {
        const got = await get(`https://www.okx.com/api/v5/market/candles?instId=${id}&bar=${CAPITAL_H[timeframe]}&limit=${OKX_PAGE}${after}`);
        bars.push(...got);
        if (got.length < OKX_PAGE) break;
        after = `&after=${Math.min(...got.map((b) => b.t))}`;
      }
      break;
    }
    case "bitget-futures":
      bars = await get(`https://api.bitget.com/api/v2/mix/market/candles?symbol=${id}&productType=USDT-FUTURES&granularity=${CAPITAL_H[timeframe]}&limit=${n}`);
      break;
    case "hyperliquid":
      bars = await get("https://api.hyperliquid.xyz/info", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ type: "candleSnapshot", req: { coin: instrument, interval: timeframe, startTime: first, endTime: now } }),
      });
      break;
    case "deribit": {
      // No 4h resolution there (1, 3, 5, 10, 15, 30, 60, 120, 180, 360, 720, 1D): its 4h candles are built from 1h ones.
      const minutes = timeframe === "4h" ? 60 : MINUTES[timeframe];
      bars = await get(
        `https://www.deribit.com/api/v2/public/get_tradingview_chart_data?instrument_name=${id}&resolution=${minutes}&start_timestamp=${first}&end_timestamp=${now}`
      );
      if (minutes !== MINUTES[timeframe]) bars = joinCandles(bars, tfMs);
      break;
    }
    case "gate-futures":
      bars = await get(`https://api.gateio.ws/api/v4/futures/usdt/candlesticks?contract=${id}&interval=${timeframe}&limit=${n}`);
      break;
    case "kucoin-futures": {
      // Each request answers the first 200 candles from `from`: one per window, together.
      const windows: number[] = [];
      for (let from = first; from <= last; from += KUCOIN_WINDOW * tfMs) windows.push(from);
      const pages = await Promise.all(
        windows.map((from) =>
          get(`https://api-futures.kucoin.com/api/v1/kline/query?symbol=${id}&granularity=${MINUTES[timeframe]}&from=${from}&to=${Math.min(from + KUCOIN_WINDOW * tfMs - 1, now)}`)
        )
      );
      bars = pages.flat();
      break;
    }
    case "kraken-futures": {
      bars = [];
      let from = first;
      for (let page = 0; page < MAX_PAGES; page++) {
        const url = `https://futures.kraken.com/api/charts/v1/trade/${id}/${timeframe}?from=${Math.floor(from / 1000)}&to=${Math.floor(now / 1000)}`;
        const got = await get(url);
        bars.push(...got);
        if (!got.length || got[got.length - 1].t >= last) break;
        from = got[got.length - 1].t + tfMs;
      }
      break;
    }
    case "htx-futures":
      bars = await get(`https://api.hbdm.com/linear-swap-ex/market/history/kline?contract_code=${id}&period=${HTX_PERIOD[timeframe]}&size=${n}`);
      break;
  }
  return { instrument, bars: tidy(bars, first, n) };
}

/** Shorter candles joined into candles of `tfMs` (aligned to it, as every venue aligns them). */
export function joinCandles(bars: readonly KlineBar[], tfMs: number): KlineBar[] {
  const out: KlineBar[] = [];
  for (const b of [...bars].sort((x, y) => x.t - y.t)) {
    const t = Math.floor(b.t / tfMs) * tfMs;
    const open = out[out.length - 1];
    if (open && open.t === t) {
      open.h = Math.max(open.h, b.h);
      open.l = Math.min(open.l, b.l);
      open.c = b.c;
    } else {
      out.push({ t, o: b.o, h: b.h, l: b.l, c: b.c });
    }
  }
  return out;
}

/** Oldest first, one candle per open time, none before `first`, at most `n`. */
function tidy(bars: KlineBar[], first: number, n: number): KlineBar[] {
  const byTime = new Map<number, KlineBar>();
  for (const b of bars) if (b.t >= first) byTime.set(b.t, b);
  return [...byTime.values()].sort((a, b) => a.t - b.t).slice(-n);
}
