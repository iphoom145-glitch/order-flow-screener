/**
 * REST candles (lib/klines, GET /api/klines): each venue's instrument id
 * matches its live adapter, each answer parses (bodies captured from the
 * venues on 2026-12-05, trimmed), paging and errors, the route, and how the
 * journal chart joins them to the live candles.
 */

import { createAdapter } from "@/lib/adapters/exchanges";
import { GET } from "@/app/api/klines/route";
import { fetchKlines, KlineError, klineInstrument, parseKlines } from "@/lib/klines/rest";
import { klineSource, mergeBars, unionBars } from "@/lib/klines/merge";
import { KLINE_VENUES, type KlineBar, type KlineVenue } from "@/lib/klines/types";

const T0 = 1796490300000; // 2026-12-05 16:45 UTC, a 5m open
const M5 = 5 * 60_000;

// ─── Bodies as the venues sent them (two candles each) ─────────────
const BODIES: Record<KlineVenue, unknown> = {
  "binance-futures": [
    [T0, "43267.20", "43267.70", "43067.50", "43110.20", "1593.502", T0 + M5 - 1, "68794313.74590", 73613, "640.618", "27654222.35010", "0"],
    [T0 + M5, "43110.10", "43185.20", "43029.90", "43080.30", "1280.272", T0 + 2 * M5 - 1, "55181674.43580", 61300, "609.810", "26286263.85050", "0"],
  ],
  "binance-spot": [
    [T0, "43286.20000000", "43286.20000000", "43086.87000000", "43127.10000000", "204.82173000", T0 + M5 - 1, "8843839.95975520", 20538, "115.75319000", "4997586.17000120", "0"],
    [T0 + M5, "43127.10000000", "43195.98000000", "43049.66000000", "43098.01000000", "148.26473000", T0 + 2 * M5 - 1, "6394411.24082260", 16338, "95.21751000", "4106379.02045020", "0"],
  ],
  "bybit-futures": {
    retCode: 0,
    retMsg: "OK",
    result: { symbol: "BTCUSDT", category: "linear", list: [[String(T0 + M5), "43104.3", "43171.6", "43021.5", "43073.8", "246.713", "10634311.9967"], [String(T0), "43263.3", "43263.5", "43063.3", "43104.3", "373.999", "16139762.7491"]] },
  },
  "bybit-spot": {
    retCode: 0,
    retMsg: "OK",
    result: { category: "spot", symbol: "BTCUSDT", list: [[String(T0 + M5), "43130.4", "43193.9", "43045.1", "43092.1", "72.25904", "3115893.2722405"], [String(T0), "43282.6", "43287.1", "43085.5", "43130.4", "82.608466", "3567738.03773302"]] },
  },
  "okx-futures": {
    code: "0",
    data: [[String(T0 + M5), "43108.8", "43177.7", "43020.9", "43076.6", "58315.15", "583.1515", "25133694.26572", "1"], [String(T0), "43266.8", "43266.8", "43062", "43108.8", "84510.41", "845.1041", "36469038.68651", "1"]],
    msg: "",
  },
  "okx-spot": {
    code: "0",
    data: [[String(T0 + M5), "43122.2", "43198.6", "43047.1", "43095.9", "74.3090865", "3204120.559709202", "3204120.559709202", "1"], [String(T0), "43281.4", "43284.5", "43086.4", "43126.7", "163.91573224", "7077161.011939602", "7077161.011939602", "1"]],
    msg: "",
  },
  "bitget-futures": {
    code: "00000",
    msg: "success",
    requestTime: 1796490994266,
    data: [[String(T0), "43267.2", "43267.2", "43049.3", "43105", "223.2698", "9634517.91354"], [String(T0 + M5), "43105", "43174.8", "43016.6", "43074.8", "135.7881", "5854505.4162"]],
  },
  hyperliquid: [
    { t: T0, T: T0 + M5 - 1, s: "BTC", i: "5m", o: "43289.0", c: "43151.0", h: "43295.0", l: "43101.0", v: "313.26359", n: 3723 },
    { t: T0 + M5, T: T0 + 2 * M5 - 1, s: "BTC", i: "5m", o: "43148.0", c: "43109.0", h: "43212.0", l: "43052.0", v: "297.8516", n: 3008 },
  ],
  deribit: {
    jsonrpc: "2.0",
    result: { volume: [65.33560351, 64.35595089], ticks: [T0, T0 + M5], status: "ok", open: [43184.5, 43028.0], low: [42984.5, 42940.5], high: [43184.5, 43091.5], cost: [2814190.0, 2768480.0], close: [43025.5, 42996.5] },
  },
  "gate-futures": [
    { o: "43267.4", v: 4695223, t: T0 / 1000, c: "43112.1", l: "43069.3", h: "43267.4", sum: "20269848.46379" },
    { o: "43109.6", v: 3185584, t: (T0 + M5) / 1000, c: "43073.9", l: "43031.1", h: "43178.2", sum: "13731309.64076" },
  ],
  "kucoin-futures": { code: "200000", data: [[T0, 43271.4, 43271.4, 43072.0, 43112.8, 54166, 2338230.332], [T0 + M5, 43116.9, 43182.8, 43039.4, 43076.6, 63094, 2720119.875]] },
  "kraken-futures": {
    candles: [
      { time: T0, open: "43224", high: "43228", low: "43015", close: "43076", volume: "58.64880000" },
      { time: T0 + M5, open: "43076", high: "43140", low: "42997", close: "43046", volume: "38.47810000" },
    ],
    more_candles: false,
  },
  "htx-futures": {
    ch: "market.BTC-USDT.kline.5min",
    status: "ok",
    data: [
      { id: T0 / 1000, open: 43266.4, close: 43108.5, high: 43266.4, low: 43056.4, amount: 33.982, vol: 33982, trade_turnover: 1466995.9302, count: 493 },
      { id: (T0 + M5) / 1000, open: 43107.4, close: 43069.4, high: 43160.6, low: 43025.5, amount: 50.382, vol: 50382, trade_turnover: 2170494.992, count: 444 },
    ],
  },
};

/** The first candle of each body above. */
const FIRST: Record<KlineVenue, KlineBar> = {
  "binance-futures": { t: T0, o: 43267.2, h: 43267.7, l: 43067.5, c: 43110.2 },
  "binance-spot": { t: T0, o: 43286.2, h: 43286.2, l: 43086.87, c: 43127.1 },
  "bybit-futures": { t: T0, o: 43263.3, h: 43263.5, l: 43063.3, c: 43104.3 },
  "bybit-spot": { t: T0, o: 43282.6, h: 43287.1, l: 43085.5, c: 43130.4 },
  "okx-futures": { t: T0, o: 43266.8, h: 43266.8, l: 43062, c: 43108.8 },
  "okx-spot": { t: T0, o: 43281.4, h: 43284.5, l: 43086.4, c: 43126.7 },
  "bitget-futures": { t: T0, o: 43267.2, h: 43267.2, l: 43049.3, c: 43105 },
  hyperliquid: { t: T0, o: 43289, h: 43295, l: 43101, c: 43151 },
  deribit: { t: T0, o: 43184.5, h: 43184.5, l: 42984.5, c: 43025.5 },
  "gate-futures": { t: T0, o: 43267.4, h: 43267.4, l: 43069.3, c: 43112.1 },
  "kucoin-futures": { t: T0, o: 43271.4, h: 43271.4, l: 43072, c: 43112.8 },
  "kraken-futures": { t: T0, o: 43224, h: 43228, l: 43015, c: 43076 },
  "htx-futures": { t: T0, o: 43266.4, h: 43266.4, l: 43056.4, c: 43108.5 },
};

const sorted = (bars: KlineBar[]) => [...bars].sort((a, b) => a.t - b.t);

describe("klineInstrument", () => {
  const symbols = ["BTCUSDT", "ETHUSDT", "SOLUSDT", "DOGEUSDT", "NVDA.US", "SOXL.US", "ANT.US"];
  it.each(KLINE_VENUES)("names %s's instrument as its live adapter does", (venue) => {
    for (const symbol of symbols) {
      expect(klineInstrument(venue, symbol)).toBe(createAdapter(venue, symbol)?.symbol ?? null);
    }
  });

  it("gives the ids the venues use for BTC", () => {
    expect(klineInstrument("okx-futures", "BTCUSDT")).toBe("BTC-USDT-SWAP");
    expect(klineInstrument("kucoin-futures", "BTCUSDT")).toBe("XBTUSDTM");
    expect(klineInstrument("kraken-futures", "BTCUSDT")).toBe("PF_XBTUSD");
    expect(klineInstrument("deribit", "BTCUSDT")).toBe("BTC-PERPETUAL");
    expect(klineInstrument("gate-futures", "BTCUSDT")).toBe("BTC_USDT");
    expect(klineInstrument("htx-futures", "BTCUSDT")).toBe("BTC-USDT");
    expect(klineInstrument("hyperliquid", "BTCUSDT")).toBe("BTC");
    expect(klineInstrument("hyperliquid", "NVDA.US")).toBe("xyz:NVDA");
  });
});

describe("parseKlines", () => {
  it.each(KLINE_VENUES)("reads %s's answer", (venue) => {
    const bars = sorted(parseKlines(venue, BODIES[venue]));
    expect(bars).toHaveLength(2);
    expect(bars[0]).toEqual(FIRST[venue]);
    expect(bars[1].t).toBe(T0 + M5);
  });

  it("reports the venue's own error", () => {
    expect(() => parseKlines("binance-futures", { code: -1121, msg: "Invalid symbol." })).toThrow("Invalid symbol.");
    expect(() => parseKlines("bybit-futures", { retCode: 10001, retMsg: "Not supported symbols" })).toThrow("Not supported symbols");
    expect(() => parseKlines("okx-futures", { code: "51001", msg: "Instrument ID does not exist", data: [] })).toThrow("Instrument ID does not exist");
    expect(() => parseKlines("bitget-futures", { code: "40034", msg: "Parameter does not exist" })).toThrow("Parameter does not exist");
    expect(() => parseKlines("kucoin-futures", { code: "400100", msg: "Contract does not exist" })).toThrow("Contract does not exist");
    expect(() => parseKlines("gate-futures", { label: "INVALID_PARAM_VALUE", message: "contract not found" })).toThrow("contract not found");
    expect(() => parseKlines("htx-futures", { status: "error", "err-msg": "invalid contract code" })).toThrow("invalid contract code");
    expect(() => parseKlines("deribit", { error: { message: "instrument_name not found", code: 10009 } })).toThrow("instrument_name not found");
    expect(() => parseKlines("kraken-futures", { error: "Not found" })).toThrow("Not found");
    expect(() => parseKlines("hyperliquid", { error: "bad coin" })).toThrow(KlineError);
  });

  it("reads an empty Deribit range and skips broken rows", () => {
    expect(parseKlines("deribit", { result: { status: "no_data", ticks: [], open: [], high: [], low: [], close: [] } })).toEqual([]);
    const bars = parseKlines("binance-futures", [[T0, "1", "2", "0.5", "1.5"], [T0 + M5, "x", "2", "1", "1"], "junk"]);
    expect(bars).toEqual([{ t: T0, o: 1, h: 2, l: 0.5, c: 1.5 }]);
  });
});

// ─── fetchKlines against a fake network ────────────────────────────
const NOW = T0 + 1000 * M5 + 125_000; // 2 min into a 5m candle
const LAST = Math.floor(NOW / M5) * M5;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

/** Binance-style rows for open times from `from` to `to` (inclusive), price = index. */
const binanceRows = (from: number, to: number) => {
  const out: unknown[][] = [];
  for (let t = from; t <= to; t += M5) out.push([t, "1", "2", "0.5", String(t / M5)]);
  return out;
};

describe("fetchKlines", () => {
  it("asks Binance for the latest candles and keeps them oldest first", async () => {
    const urls: string[] = [];
    const fake = async (url: string) => {
      urls.push(url);
      return json(binanceRows(LAST - 9 * M5, LAST));
    };
    const { instrument, bars } = await fetchKlines("binance-futures", "btcusdt", "5m", 10, { fetch: fake, now: NOW });
    expect(instrument).toBe("BTCUSDT");
    expect(urls).toEqual(["https://fapi.binance.com/fapi/v1/klines?symbol=BTCUSDT&interval=5m&limit=10"]);
    expect(bars).toHaveLength(10);
    expect(bars[0].t).toBe(LAST - 9 * M5);
    expect(bars[9].t).toBe(LAST);
  });

  it("pages OKX 300 at a time, older with `after`", async () => {
    const urls: string[] = [];
    const fake = async (url: string) => {
      urls.push(url);
      const after = Number(new URL(url).searchParams.get("after") ?? LAST + M5);
      const rows: unknown[][] = [];
      for (let i = 1; i <= 300; i++) {
        const t = after - i * M5;
        rows.push([String(t), "1", "2", "0.5", "1", "0", "0", "0", "1"]);
      }
      return json({ code: "0", msg: "", data: rows });
    };
    const { bars } = await fetchKlines("okx-futures", "BTCUSDT", "5m", 500, { fetch: fake, now: NOW });
    expect(urls).toHaveLength(2);
    expect(urls[0]).toBe("https://www.okx.com/api/v5/market/candles?instId=BTC-USDT-SWAP&bar=5m&limit=300");
    expect(new URL(urls[1]).searchParams.get("after")).toBe(String(LAST - 299 * M5));
    expect(bars).toHaveLength(500);
    expect(bars[0].t).toBe(LAST - 499 * M5);
    expect(bars[499].t).toBe(LAST);
    expect(new Set(bars.map((b) => b.t)).size).toBe(500);
  });

  it("asks KuCoin in windows of 200 candles", async () => {
    const urls: string[] = [];
    const fake = async (url: string) => {
      urls.push(url);
      const q = new URL(url).searchParams;
      const from = Number(q.get("from"));
      const to = Math.min(Number(q.get("to")), LAST);
      const rows: number[][] = [];
      for (let t = from; t <= to; t += M5) rows.push([t, 1, 2, 0.5, 1, 10, 100]);
      return json({ code: "200000", data: rows });
    };
    const { bars } = await fetchKlines("kucoin-futures", "BTCUSDT", "5m", 500, { fetch: fake, now: NOW });
    expect(urls).toHaveLength(3);
    const windows = urls.map((u) => new URL(u).searchParams);
    expect(Number(windows[0].get("from"))).toBe(LAST - 499 * M5);
    expect(Number(windows[1].get("from"))).toBe(LAST - 299 * M5);
    expect(Number(windows[2].get("to"))).toBe(NOW);
    expect(windows[0].get("symbol")).toBe("XBTUSDTM");
    expect(bars).toHaveLength(500);
    expect(bars[499].t).toBe(LAST);
  });

  it("posts Hyperliquid's candle request with the window", async () => {
    let sent: { url: string; init?: RequestInit } | null = null;
    const fake = async (url: string, init?: RequestInit) => {
      sent = { url, init };
      return json([{ t: LAST, T: LAST + M5 - 1, s: "BTC", i: "5m", o: "1", c: "1", h: "1", l: "1", v: "0", n: 0 }]);
    };
    const { bars } = await fetchKlines("hyperliquid", "BTCUSDT", "5m", 500, { fetch: fake, now: NOW });
    expect(bars).toHaveLength(1);
    const request = sent as unknown as { url: string; init: RequestInit };
    expect(request.url).toBe("https://api.hyperliquid.xyz/info");
    expect(request.init.method).toBe("POST");
    expect(JSON.parse(String(request.init.body))).toEqual({ type: "candleSnapshot", req: { coin: "BTC", interval: "5m", startTime: LAST - 499 * M5, endTime: NOW } });
  });

  it("uses each venue's timeframe words", async () => {
    const urls: string[] = [];
    const fake = async (url: string) => {
      urls.push(url);
      if (url.includes("bybit")) return json({ retCode: 0, result: { list: [] } });
      if (url.includes("deribit")) return json({ result: { status: "no_data" } });
      if (url.includes("hbdm")) return json({ status: "ok", data: [] });
      if (url.includes("bitget")) return json({ code: "00000", data: [] });
      return json({ candles: [], more_candles: false });
    };
    await fetchKlines("bybit-futures", "BTCUSDT", "4h", 10, { fetch: fake, now: NOW });
    await fetchKlines("deribit", "BTCUSDT", "1h", 10, { fetch: fake, now: NOW });
    await fetchKlines("htx-futures", "BTCUSDT", "4h", 10, { fetch: fake, now: NOW });
    await fetchKlines("bitget-futures", "BTCUSDT", "1h", 10, { fetch: fake, now: NOW });
    await fetchKlines("kraken-futures", "BTCUSDT", "15m", 10, { fetch: fake, now: NOW });
    expect(urls[0]).toContain("category=linear&symbol=BTCUSDT&interval=240&limit=10");
    expect(urls[1]).toContain("instrument_name=BTC-PERPETUAL&resolution=60");
    expect(urls[2]).toContain("contract_code=BTC-USDT&period=4hour&size=10");
    expect(urls[3]).toContain("productType=USDT-FUTURES&granularity=1H&limit=10");
    expect(urls[4]).toMatch(/\/trade\/PF_XBTUSD\/15m\?from=\d+&to=\d+$/);
  });

  it("builds Deribit's 4h candles from its 1h ones", async () => {
    const H1 = 3_600_000;
    const H4 = 4 * H1;
    const now = 1796486400000 + 2 * H1 + 60_000; // 2 h into a 4h candle
    const last4h = Math.floor(now / H4) * H4;
    const urls: string[] = [];
    const fake = async (url: string) => {
      urls.push(url);
      // The previous 4h candle (4 hours) and the 3 hours of the forming one.
      const ticks = [-4, -3, -2, -1, 0, 1, 2].map((i) => last4h + i * H1);
      return json({
        result: {
          status: "ok",
          ticks,
          open: [10, 11, 12, 13, 20, 21, 22],
          high: [11, 15, 13, 14, 21, 25, 23],
          low: [9, 10, 8, 12, 19, 20, 18],
          close: [11, 12, 13, 14, 21, 22, 23],
        },
      });
    };
    const { bars } = await fetchKlines("deribit", "BTCUSDT", "4h", 2, { fetch: fake, now });
    expect(new URL(urls[0]).searchParams.get("resolution")).toBe("60");
    expect(Number(new URL(urls[0]).searchParams.get("start_timestamp"))).toBe(last4h - H4);
    expect(bars).toEqual([
      { t: last4h - H4, o: 10, h: 15, l: 8, c: 14 },
      { t: last4h, o: 20, h: 25, l: 18, c: 23 },
    ]);
  });

  it("turns failures into KlineError", async () => {
    const down = async () => {
      throw new TypeError("fetch failed");
    };
    await expect(fetchKlines("binance-futures", "BTCUSDT", "5m", 10, { fetch: down, now: NOW })).rejects.toThrow(KlineError);
    const refused = async () => json({ code: -1121, msg: "Invalid symbol." }, 400);
    await expect(fetchKlines("binance-futures", "NOPEUSDT", "5m", 10, { fetch: refused, now: NOW })).rejects.toThrow("Invalid symbol.");
    const html = async () => new Response("<html>bad gateway</html>", { status: 502 });
    await expect(fetchKlines("bybit-futures", "BTCUSDT", "5m", 10, { fetch: html, now: NOW })).rejects.toThrow("without JSON");
    await expect(fetchKlines("deribit", "NVDA.US", "5m", 10, { fetch: html, now: NOW })).rejects.toThrow("does not list");
  });
});

// ─── The route ─────────────────────────────────────────────────────
describe("GET /api/klines", () => {
  const call = (query: string) => GET(new Request(`http://localhost/api/klines?${query}`));
  afterEach(() => jest.restoreAllMocks());

  it("checks its parameters", async () => {
    expect((await call("venue=binance-futures&symbol=BTC%20USDT&timeframe=5m")).status).toBe(400);
    expect((await call("venue=binance-futures&symbol=BTCUSDT&timeframe=2m")).status).toBe(400);
    const unsupported = await call("venue=coinbase-spot&symbol=BTCUSDT&timeframe=5m");
    expect(await unsupported.json()).toEqual({ available: false, reason: "no REST candles for coinbase-spot" });
    const unlisted = await call("venue=deribit&symbol=NVDA.US&timeframe=5m");
    expect(((await unlisted.json()) as { available: boolean }).available).toBe(false);
  });

  it("answers the venue's candles and reuses them for 10 s", async () => {
    const now = Date.now();
    const last = Math.floor(now / M5) * M5;
    const spy = jest.spyOn(globalThis, "fetch").mockImplementation(async () => json(binanceRows(last - 5 * M5, last)));
    const first = await call("venue=binance-futures&symbol=BTCUSDT&timeframe=5m&limit=3");
    const body = (await first.json()) as { available: boolean; instrument: string; now: number; bars: KlineBar[] };
    expect(first.headers.get("Cache-Control")).toBe("no-store");
    expect(body.available).toBe(true);
    expect(body.instrument).toBe("BTCUSDT");
    expect(Math.abs(body.now - now)).toBeLessThan(5_000);
    // The latest 3 candles of the route's own clock (a 5m boundary may pass during the test).
    const routeFirst = Math.floor(body.now / M5) * M5 - 2 * M5;
    expect(body.bars.map((b) => b.t)).toEqual([last - 2 * M5, last - M5, last].filter((t) => t >= routeFirst));
    await call("venue=binance-futures&symbol=BTCUSDT&timeframe=5m&limit=3");
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it("answers 502 when the venue fails, and asks again next time", async () => {
    const spy = jest.spyOn(globalThis, "fetch").mockImplementation(async () => {
      throw new TypeError("fetch failed");
    });
    const failed = await call("venue=bybit-futures&symbol=ETHUSDT&timeframe=1h&limit=5");
    expect(failed.status).toBe(502);
    expect(((await failed.json()) as { error: string }).error).toContain("bybit-futures");
    await call("venue=bybit-futures&symbol=ETHUSDT&timeframe=1h&limit=5");
    expect(spy).toHaveBeenCalledTimes(2);
  });
});

// ─── On the page ───────────────────────────────────────────────────
describe("klineSource", () => {
  it("prefers Binance, else the first venue with REST candles", () => {
    expect(klineSource(["bybit-futures", "binance-futures", "okx-futures"], "perpetual")).toBe("binance-futures");
    expect(klineSource(["kraken-futures", "okx-futures"], "perpetual")).toBe("kraken-futures");
    expect(klineSource(["coinbase-spot", "okx-spot"], "spot")).toBe("okx-spot");
    expect(klineSource(["coinbase-spot"], "spot")).toBeNull();
    expect(klineSource(["finnhub-forex"], "forex")).toBeNull();
  });
});

describe("mergeBars", () => {
  const b = (t: number, o: number, h: number, l: number, c: number): KlineBar => ({ t, o, h, l, c });
  const rest = [b(T0, 10, 12, 9, 11), b(T0 + M5, 11, 13, 10, 12), b(T0 + 2 * M5, 12, 14, 11, 13)];
  // Fetched 1 min into the third candle: the first two are final.
  const fetchedAt = T0 + 2 * M5 + 60_000;

  it("puts the REST candles before the live ones", () => {
    const live = [b(T0 + 3 * M5, 13, 13, 13, 13)];
    expect(mergeBars(rest, live, { sameVenue: false, fetchedAt, barMs: M5 })).toEqual([...rest, ...live]);
    expect(mergeBars([], live, { sameVenue: true, fetchedAt, barMs: M5 })).toEqual(live);
    expect(mergeBars(rest, [], { sameVenue: true, fetchedAt, barMs: M5 })).toEqual(rest);
  });

  it("keeps the page's candles for a set of venues", () => {
    const live = [b(T0 + M5, 11.5, 12.5, 11, 12), b(T0 + 2 * M5, 12, 14.5, 12, 14)];
    const merged = mergeBars(rest, live, { sameVenue: false, fetchedAt, barMs: M5 });
    expect(merged).toEqual([rest[0], live[0], live[1]]);
  });

  it("for the view's own venue, takes the finished REST candle and joins the forming one", () => {
    // The page joined the second candle late (missed its open and low) and is building the third.
    const live = [b(T0 + M5, 11.5, 13, 11, 12), b(T0 + 2 * M5, 12.5, 14.5, 12, 14)];
    const merged = mergeBars(rest, live, { sameVenue: true, fetchedAt, barMs: M5 });
    expect(merged).toEqual([rest[0], rest[1], b(T0 + 2 * M5, 12, 14.5, 11, 14)]);
  });

  it("treats a candle that closed just before the fetch as still forming", () => {
    const live = [b(T0 + 2 * M5, 12.5, 15, 12, 14)];
    const merged = mergeBars(rest, live, { sameVenue: true, fetchedAt: T0 + 3 * M5 + 2_000, barMs: M5 });
    expect(merged[2]).toEqual(b(T0 + 2 * M5, 12, 15, 11, 14));
  });
});

describe("unionBars", () => {
  it("lets the newer load win and keeps the newest `max`", () => {
    const older = [{ t: 1, o: 1, h: 1, l: 1, c: 1 }, { t: 2, o: 2, h: 2, l: 2, c: 2 }];
    const newer = [{ t: 2, o: 9, h: 9, l: 9, c: 9 }, { t: 3, o: 3, h: 3, l: 3, c: 3 }];
    expect(unionBars(older, newer, 10).map((x) => x.o)).toEqual([1, 9, 3]);
    expect(unionBars(older, newer, 2).map((x) => x.t)).toEqual([2, 3]);
  });
});
