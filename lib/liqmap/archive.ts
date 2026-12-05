// ============================================================
// LIQUIDATION MAP — reading the exporter's research archive (Node only)
//   <ORDERFLOW_ARCHIVE_DIR>/flow/<SYMBOL>/<UTC day>.jsonl, one line a minute
// Day files are append-only, so each is parsed once and then only its new
// bytes are read; the parsed minutes stay in memory.
// ============================================================

import { promises as fs } from "node:fs";
import path from "node:path";
import { LIQ_VENUES, isLiqVenue, type LiqEvent, type LiqMapPayload, type LiqMinute } from "./types";

export const DAY_MS = 86_400_000;
const DAY_FILE = /^(\d{4}-\d{2}-\d{2})\.jsonl$/;

export function archiveDir(): string | null {
  return process.env.ORDERFLOW_ARCHIVE_DIR?.trim() || null;
}

interface ParsedLine {
  minute: LiqMinute;
  /** Present when the line lists its liquidations one by one. */
  events: LiqEvent[] | null;
}

const num = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) ? value : 0);

/** One archived minute; null when the line is not a usable minute. */
export function parseFlowLine(line: string): ParsedLine | null {
  let r: Record<string, unknown>;
  try {
    r = JSON.parse(line);
  } catch {
    return null; // e.g. a line cut by a crash
  }
  const t = r?.t, o = r?.open, h = r?.high, l = r?.low, c = r?.close;
  if (![t, o, h, l, c].every((v) => typeof v === "number" && Number.isFinite(v) && v > 0)) return null;

  const volumeBase = num(r.volumeBase);
  const volumeUSD = num(r.volumeUSD);
  const vwap = volumeBase > 0 && volumeUSD > 0 ? volumeUSD / volumeBase : (c as number);
  const buyShare = volumeUSD > 0 ? Math.min(1, Math.max(0, num(r.buyUSD) / volumeUSD)) : 0.5;

  let oiShare: number[] | null = null;
  const state = r.state as { derivatives?: { oiByVenue?: Array<{ venue?: unknown; oiUSD?: unknown }> } } | null | undefined;
  const byVenue = state?.derivatives?.oiByVenue;
  if (Array.isArray(byVenue)) {
    const values = LIQ_VENUES.map((venue) => {
      const row = byVenue.find((x) => x?.venue === venue);
      const value = num(row?.oiUSD);
      return value > 0 ? value : 0;
    });
    const sum = values.reduce((a, b) => a + b, 0);
    if (sum > 0) oiShare = values.map((v) => v / sum);
  }

  let liqByVenue: number[] | null = null;
  const liqVenues = r.liqByVenueUSD;
  if (liqVenues && typeof liqVenues === "object") {
    const values = LIQ_VENUES.map((venue) => num((liqVenues as Record<string, unknown>)[venue]));
    if (values.some((v) => v > 0)) liqByVenue = values;
  }

  let events: LiqEvent[] | null = null;
  if (Array.isArray(r.liqs)) {
    events = [];
    for (const e of r.liqs as Array<Record<string, unknown>>) {
      const side = e?.side;
      if (!isLiqVenue(e?.venue) || (side !== "long" && side !== "short")) continue;
      const at = num(e.tMs), price = num(e.price), usd = num(e.usd);
      if (at > 0 && price > 0 && usd > 0) events.push({ t: at, venue: e.venue, side, price, usd });
    }
  }

  const oi = num(r.oiUSD);
  return {
    minute: {
      t: t as number,
      o: o as number,
      h: h as number,
      l: l as number,
      c: c as number,
      vwap,
      volumeUSD,
      buyShare,
      oiUSD: oi > 0 ? oi : null,
      oiShare,
      liqLongUSD: num(r.liqLongUSD),
      liqShortUSD: num(r.liqShortUSD),
      liqByVenue,
      listed: events !== null,
    },
    events,
  };
}

interface DayCache {
  size: number;
  minutes: Map<number, ParsedLine>;
  /** Bytes after the last newline, waiting for the rest of their line. */
  rest: string;
}

const days = new Map<string, DayCache>();

async function readDay(file: string): Promise<DayCache> {
  const { size } = await fs.stat(file);
  let day = days.get(file);
  if (day && day.size === size) return day;
  let start = 0;
  if (day && size > day.size) start = day.size; // appended since
  else day = { size: 0, minutes: new Map(), rest: "" };

  const handle = await fs.open(file, "r");
  try {
    const buffer = Buffer.alloc(size - start);
    await handle.read(buffer, 0, buffer.length, start);
    const text = day.rest + buffer.toString("utf8");
    const lines = text.split("\n");
    day.rest = lines.pop() ?? "";
    for (const line of lines) {
      const parsed = line.trim() ? parseFlowLine(line) : null;
      if (parsed) day.minutes.set(parsed.minute.t, parsed); // a rewritten minute replaces the earlier copy
    }
    day.size = size;
  } finally {
    await handle.close();
  }
  days.set(file, day);
  return day;
}

export interface FlowHistory {
  minutes: LiqMinute[];
  /** Liquidations of the minutes that list them one by one. */
  events: LiqEvent[];
}

/** Archived minutes of `symbol` from `from` on (ms), oldest first. Null when the symbol has no folder. */
export async function readFlowHistory(dir: string, symbol: string, from: number): Promise<FlowHistory | null> {
  const folder = path.join(dir, "flow", symbol);
  let names: string[];
  try {
    names = await fs.readdir(folder);
  } catch {
    return null;
  }
  const firstDay = new Date(Math.floor(from / DAY_MS) * DAY_MS).toISOString().slice(0, 10);
  const files = names.filter((n) => DAY_FILE.test(n) && n.slice(0, 10) >= firstDay).sort();
  const byMinute = new Map<number, ParsedLine>();
  for (const name of files) {
    const day = await readDay(path.join(folder, name));
    for (const [t, parsed] of day.minutes) if (t >= from) byMinute.set(t, parsed);
  }
  const ordered = [...byMinute.values()].sort((a, b) => a.minute.t - b.minute.t);
  return { minutes: ordered.map((p) => p.minute), events: ordered.flatMap((p) => p.events ?? []) };
}

const round = (value: number, digits: number) => {
  const f = 10 ** digits;
  return Math.round(value * f) / f;
};

/** Minutes and events in the payload's column layout. */
export function toPayload(symbol: string, history: FlowHistory): LiqMapPayload {
  const m = history.minutes;
  return {
    available: true,
    symbol,
    venues: LIQ_VENUES,
    minutes: {
      t: m.map((x) => x.t),
      o: m.map((x) => round(x.o, 2)),
      h: m.map((x) => round(x.h, 2)),
      l: m.map((x) => round(x.l, 2)),
      c: m.map((x) => round(x.c, 2)),
      vwap: m.map((x) => round(x.vwap, 2)),
      vol: m.map((x) => Math.round(x.volumeUSD)),
      buy: m.map((x) => round(x.buyShare, 4)),
      oi: m.map((x) => (x.oiUSD == null ? null : Math.round(x.oiUSD))),
      share: m.map((x) => (x.oiShare ? x.oiShare.map((s) => round(s, 5)) : null)),
      liqL: m.map((x) => round(x.liqLongUSD, 2)),
      liqS: m.map((x) => round(x.liqShortUSD, 2)),
      liqV: m.map((x) => (x.liqByVenue ? x.liqByVenue.map((v) => round(v, 2)) : null)),
      listed: m.map((x) => (x.listed ? 1 : 0)),
    },
    events: history.events.map((e) => [e.t, LIQ_VENUES.indexOf(e.venue), e.side === "long" ? 1 : -1, round(e.price, 2), round(e.usd, 2)]),
  };
}
