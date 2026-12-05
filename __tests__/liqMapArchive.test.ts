/**
 * @jest-environment node
 */
// ============================================================
// Liquidation map: reading the exporter's archived minutes and the
// GET /api/liquidation-map payload.
// ============================================================

import { appendFileSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { GET } from "@/app/api/liquidation-map/route";
import { parseFlowLine, readFlowHistory, toPayload } from "@/lib/liqmap/archive";
import { LIQ_VENUES, eventsFromPayload, minutesFromPayload, type LiqMapPayload } from "@/lib/liqmap/types";

const T0 = Date.UTC(2026, 10, 29, 23, 58);
const MIN = 60_000;

function line(i: number, extra: Record<string, unknown> = {}) {
  return JSON.stringify({
    v: 1,
    t: T0 + i * MIN,
    covered: true,
    open: 60_000 + i,
    high: 60_050 + i,
    low: 59_950 + i,
    close: 60_010 + i,
    volumeBase: 10,
    volumeUSD: 600_200,
    buyUSD: 450_150,
    sellUSD: 150_050,
    liqLongUSD: 1_000,
    liqShortUSD: 3_000,
    liqByVenueUSD: { binance: 2_500, okx: 1_500 },
    oiUSD: 22_000_000_000,
    state: { derivatives: { oiByVenue: [{ venue: "okx", oiUSD: 1_000 }, { venue: "binance", oiUSD: 3_000 }] } },
    events: [],
    ...extra,
  });
}

function archive(files: Record<string, string[]>) {
  const dir = mkdtempSync(path.join(tmpdir(), "liqmap-"));
  mkdirSync(path.join(dir, "flow", "BTCUSDT"), { recursive: true });
  for (const [name, lines] of Object.entries(files)) writeFileSync(path.join(dir, "flow", "BTCUSDT", name), lines.map((l) => l + "\n").join(""));
  return dir;
}

describe("archived minute", () => {
  test("keeps what the map needs, venues in a fixed order", () => {
    const parsed = parseFlowLine(line(0))!;
    expect(parsed.minute).toMatchObject({ t: T0, o: 60_000, h: 60_050, l: 59_950, c: 60_010, oiUSD: 22e9, liqLongUSD: 1_000, liqShortUSD: 3_000 });
    expect(parsed.minute.vwap).toBeCloseTo(60_020);
    expect(parsed.minute.buyShare).toBeCloseTo(0.75);
    const share = parsed.minute.oiShare!;
    expect(share[LIQ_VENUES.indexOf("binance")]).toBeCloseTo(0.75);
    expect(share[LIQ_VENUES.indexOf("okx")]).toBeCloseTo(0.25);
    expect(parsed.minute.liqByVenue![LIQ_VENUES.indexOf("okx")]).toBe(1_500);
    expect(parsed.events).toBeNull(); // this line does not list liquidations one by one
  });

  test("lists liquidations one by one when the line has them; anything else is skipped", () => {
    const parsed = parseFlowLine(
      line(0, {
        liqs: [
          { tMs: T0 + 1_000, venue: "gate", side: "short", price: 60_020, usd: 5_000, qtyBase: 0.083 },
          { tMs: T0 + 2_000, venue: "nowhere", side: "long", price: 1, usd: 1 },
        ],
      })
    )!;
    expect(parsed.events).toEqual([{ t: T0 + 1_000, venue: "gate", side: "short", price: 60_020, usd: 5_000 }]);
    expect(parseFlowLine('{"t": 1, "open": 1')).toBeNull();
    expect(parseFlowLine(JSON.stringify({ t: T0, open: 1, high: 1, low: 1 }))).toBeNull();
    // No state and no volume: no venue split, even taker share.
    const bare = parseFlowLine(line(0, { state: null, volumeBase: 0, volumeUSD: 0 }))!;
    expect(bare.minute).toMatchObject({ oiShare: null, buyShare: 0.5, vwap: 60_010 });
  });
});

describe("archive history", () => {
  test("reads day files from a date on, rewritten minutes once, then only what was appended", async () => {
    const dir = archive({
      "2026-11-28.jsonl": [line(-3000)],
      "2026-11-29.jsonl": [line(0), line(1), line(1, { close: 61_000 })],
      "2026-11-30.jsonl": [line(2)],
    });
    let history = (await readFlowHistory(dir, "BTCUSDT", T0))!;
    expect(history.minutes.map((m) => m.t)).toEqual([T0, T0 + MIN, T0 + 2 * MIN]);
    expect(history.minutes[1].c).toBe(61_000);
    expect(history.minutes.every((m) => !m.listed)).toBe(true);

    // The exporter appends the next minute, the first with liquidations listed, then half a line.
    const today = path.join(dir, "flow", "BTCUSDT", "2026-11-30.jsonl");
    appendFileSync(today, line(3, { liqs: [] }) + "\n" + line(4).slice(0, 40));
    history = (await readFlowHistory(dir, "BTCUSDT", T0))!;
    expect(history.minutes).toHaveLength(4);
    expect(history.minutes.map((m) => m.listed)).toEqual([false, false, false, true]);
    appendFileSync(today, line(4).slice(40) + "\n");
    history = (await readFlowHistory(dir, "BTCUSDT", T0))!;
    expect(history.minutes.at(-1)!.t).toBe(T0 + 4 * MIN);

    expect(await readFlowHistory(dir, "ETHUSDT", T0)).toBeNull();
  });

  test("payload columns round-trip", async () => {
    const dir = archive({ "2026-11-29.jsonl": [line(0), line(1, { liqs: [{ tMs: T0 + MIN + 5, venue: "bybit", side: "long", price: 59_990, usd: 1_234.567 }] })] });
    const history = (await readFlowHistory(dir, "BTCUSDT", T0))!;
    const payload = JSON.parse(JSON.stringify(toPayload("BTCUSDT", history))) as LiqMapPayload;
    const minutes = minutesFromPayload(payload.minutes!);
    expect(minutes).toHaveLength(2);
    expect(minutes[0].oiShare![LIQ_VENUES.indexOf("binance")]).toBeCloseTo(0.75, 4);
    expect(eventsFromPayload(payload.events!)).toEqual([{ t: T0 + MIN + 5, venue: "bybit", side: "long", price: 59_990, usd: 1_234.57 }]);
  });
});

describe("GET /api/liquidation-map", () => {
  const saved = process.env.ORDERFLOW_ARCHIVE_DIR;
  afterEach(() => {
    if (saved === undefined) delete process.env.ORDERFLOW_ARCHIVE_DIR;
    else process.env.ORDERFLOW_ARCHIVE_DIR = saved;
  });
  const get = async (query: string) => {
    const res = await GET(new Request(`http://localhost/api/liquidation-map?${query}`));
    return { status: res.status, body: (await res.json()) as LiqMapPayload & { error?: string } };
  };

  test("needs an archive folder and a symbol it has", async () => {
    delete process.env.ORDERFLOW_ARCHIVE_DIR;
    expect((await get("symbol=BTCUSDT")).body.available).toBe(false);
    process.env.ORDERFLOW_ARCHIVE_DIR = archive({});
    expect((await get("symbol=ETHUSDT")).body).toMatchObject({ available: false });
    expect((await get("symbol=../x")).status).toBe(400);
    expect((await get("symbol=BTCUSDT&since=abc")).status).toBe(400);
  });

  test("returns the minutes, or only the newer ones", async () => {
    const recent = Date.now() - 10 * MIN;
    const at = (i: number) => line(0, { t: recent + i * MIN });
    const day = new Date(recent).toISOString().slice(0, 10);
    process.env.ORDERFLOW_ARCHIVE_DIR = archive({ [`${day}.jsonl`]: [at(0), at(1), at(2)] });
    const all = await get("symbol=BTCUSDT&days=1");
    expect(all.body.minutes!.t).toEqual([recent, recent + MIN, recent + 2 * MIN]);
    const newer = await get(`symbol=BTCUSDT&since=${recent + MIN}`);
    expect(newer.body.minutes!.t).toEqual([recent + 2 * MIN]);
  });
});
