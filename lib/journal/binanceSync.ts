// ============================================================
// TRADING JOURNAL — sync from Binance USDⓈ-M futures (Node only)
// Reads fills, funding, leverage and the wallet balance with a READ-ONLY
// API key, turns fills into round trips (binance.ts) and merges them into
// trades.json: new positions are added, ones already in the journal (by
// externalId, or a hand-entered / imported trade at the same entry) get the
// exchange's numbers while the setup, tags, notes, rating, emotion and
// snapshot stay as written. Nothing here places or changes orders.
//
//   BINANCE_API_KEY / BINANCE_API_SECRET   read-only key (required)
//   BINANCE_SYNC_SYMBOLS                   default BTCUSDT, comma separated
//   BINANCE_SYNC_SINCE                     first day to read, e.g. 2026-12-01 (default: 7 days ago)
//
// <journal>/binance-sync.json keeps where the next sync starts.
// ============================================================

import { promises as fs } from "node:fs";
import path from "node:path";
import { USDMClient } from "binance";
import { addFunding, roundTrips, samePosition, syncedFields, tripNote, type BinanceFill, type RoundTrip } from "./binance";
import { killzoneTag } from "./killzone";
import { newTradeId, updateTrades } from "./store";
import { positionProblem, type JournalTrade } from "./types";

/** The few read-only calls the sync makes; a fake one in tests. */
export interface BinanceReader {
  accountTrades(params: { symbol: string; startTime?: number; endTime?: number; fromId?: number; limit: number }): Promise<unknown[]>;
  fundingIncome(params: { symbol: string; startTime: number; endTime: number; limit: number }): Promise<unknown[]>;
  leverage(symbol: string): Promise<number | null>;
  walletUSDT(): Promise<number | null>;
}

export interface SyncConfig {
  symbols: string[];
  since: number;
}

export interface SyncState {
  version: 1;
  lastSync: number | null;
  /** Per symbol: the time the next read starts from (the oldest open trip, or after the last fill). */
  resumeFrom: Record<string, number>;
}

export interface SyncResult {
  fills: number;
  added: number;
  updated: number;
  linked: number;
  open: number;
  lastSync: number;
}

const WEEK = 7 * 86_400_000;
const STATE_FILE = "binance-sync.json";
const n = (v: unknown) => Number(v);

export function binanceConfigured(): boolean {
  return Boolean(process.env.BINANCE_API_KEY?.trim() && process.env.BINANCE_API_SECRET?.trim());
}

export function syncConfig(now = Date.now()): SyncConfig {
  const symbols = (process.env.BINANCE_SYNC_SYMBOLS ?? "BTCUSDT")
    .split(",")
    .map((s) => s.trim().toUpperCase())
    .filter((s) => /^[A-Z0-9]{2,20}$/.test(s));
  const sinceText = process.env.BINANCE_SYNC_SINCE?.trim();
  const since = sinceText ? Date.parse(sinceText) : NaN;
  return { symbols: symbols.length ? symbols : ["BTCUSDT"], since: Number.isFinite(since) ? since : now - WEEK };
}

export function binanceReader(): BinanceReader {
  const client = new USDMClient({ api_key: process.env.BINANCE_API_KEY!.trim(), api_secret: process.env.BINANCE_API_SECRET!.trim() });
  return {
    accountTrades: (p) => client.getAccountTrades(p) as Promise<unknown[]>,
    fundingIncome: (p) => client.getIncomeHistory({ ...p, incomeType: "FUNDING_FEE" }) as Promise<unknown[]>,
    leverage: async (symbol) => {
      const config = await client.getFuturesSymbolConfig({ symbol });
      const leverage = n(config.find((c) => c.symbol === symbol)?.leverage);
      return leverage > 0 ? leverage : null;
    },
    walletUSDT: async () => {
      const balance = n((await client.getBalanceV3()).find((b) => b.asset === "USDT")?.balance);
      return Number.isFinite(balance) ? balance : null;
    },
  };
}

export async function readSyncState(dir: string): Promise<SyncState> {
  try {
    const parsed = JSON.parse(await fs.readFile(path.join(dir, STATE_FILE), "utf8")) as Partial<SyncState>;
    return { version: 1, lastSync: parsed.lastSync ?? null, resumeFrom: parsed.resumeFrom ?? {} };
  } catch {
    return { version: 1, lastSync: null, resumeFrom: {} };
  }
}

async function writeSyncState(dir: string, state: SyncState) {
  const file = path.join(dir, STATE_FILE);
  await fs.writeFile(`${file}.tmp`, JSON.stringify(state, null, 1), "utf8");
  await fs.rename(`${file}.tmp`, file);
}

function toFill(raw: unknown): BinanceFill {
  const r = raw as Record<string, unknown>;
  return {
    id: n(r.id), orderId: n(r.orderId), symbol: String(r.symbol), time: n(r.time),
    side: r.side === "SELL" ? "SELL" : "BUY",
    positionSide: r.positionSide === "LONG" || r.positionSide === "SHORT" ? r.positionSide : "BOTH",
    price: n(r.price), qty: n(r.qty), realizedPnl: n(r.realizedPnl), commission: n(r.commission), commissionAsset: String(r.commissionAsset ?? "USDT"),
  };
}

/** Fills from `start` to `end`, a week per request (the API's limit), paging by id past 1,000. */
async function readFills(api: BinanceReader, symbol: string, start: number, end: number): Promise<BinanceFill[]> {
  const fills = new Map<number, BinanceFill>();
  for (let from = start; from <= end; from += WEEK) {
    const to = Math.min(end, from + WEEK - 1);
    let page = (await api.accountTrades({ symbol, startTime: from, endTime: to, limit: 1000 })).map(toFill);
    for (;;) {
      for (const f of page) if (f.time >= from && f.time <= to) fills.set(f.id, f);
      if (page.length < 1000 || page[page.length - 1].time > to) break;
      page = (await api.accountTrades({ symbol, fromId: page[page.length - 1].id + 1, limit: 1000 })).map(toFill);
    }
  }
  return [...fills.values()];
}

async function readFunding(api: BinanceReader, symbol: string, start: number, end: number) {
  const out: { symbol: string; time: number; income: number }[] = [];
  for (let from = start; from <= end; from += WEEK) {
    const rows = await api.fundingIncome({ symbol, startTime: from, endTime: Math.min(end, from + WEEK - 1), limit: 1000 });
    for (const raw of rows) {
      const r = raw as Record<string, unknown>;
      if (r.asset == null || r.asset === "USDT" || r.asset === "USDC") out.push({ symbol, time: n(r.time), income: n(r.income) });
    }
  }
  return out;
}

const textOf = (trade: JournalTrade) => JSON.stringify([trade.entry, trade.stop, trade.target, trade.riskUSD, trade.feePct, trade.status, trade.exitPrice, trade.exitTime, trade.entryTime, trade.externalId]);

/** Merge trips into the trades (pure apart from ids); returns the counts. */
export function mergeTrips(
  trades: JournalTrade[],
  trips: { trip: RoundTrip; leverage: number }[],
  accountUSD: number | null,
  now: number
): { trades: JournalTrade[]; added: number; updated: number; linked: number } {
  let added = 0, updated = 0, linked = 0;
  const out = [...trades];
  for (const { trip, leverage } of trips) {
    const probe = syncedFields(trip, leverage);
    let index = out.findIndex((t) => t.externalId === probe.externalId);
    const isLink = index < 0;
    if (isLink) index = out.findIndex((t) => samePosition(t, probe));

    if (index >= 0) {
      const old = out[index];
      const fields = syncedFields(trip, leverage, old.stop);
      // Keep a target the trader set if it still fits the side.
      if (positionProblem(fields.side, fields.entry, fields.stop, old.target) === null) fields.target = old.target;
      const next: JournalTrade = { ...old, ...fields };
      if (isLink) {
        next.tags = [...new Set([...old.tags.filter((t) => !t.startsWith("kz-")), "binance", killzoneTag(fields.entryTime)])].slice(0, 12);
        if (!old.notes || old.notes.startsWith("Imported from exchange history")) next.notes = tripNote(trip, leverage);
        linked++;
      } else if (old.notes.startsWith("Binance sync:")) {
        next.notes = tripNote(trip, leverage); // refresh our own note only
      }
      if (isLink || textOf(next) !== textOf(old)) {
        next.updatedAt = now;
        out[index] = next;
        if (!isLink) updated++;
      }
      continue;
    }

    const fields = syncedFields(trip, leverage);
    const account = accountUSD && accountUSD > 0 ? accountUSD : 0;
    out.push({
      ...fields,
      id: newTradeId(now + added),
      createdAt: now,
      updatedAt: now,
      venue: "binance-futures",
      marketType: "perp",
      timeframe: "",
      accountUSD: Number(account.toFixed(2)),
      riskPct: account > 0 ? Number(Math.min(100, (fields.riskUSD / account) * 100).toFixed(4)) : 0,
      setup: "",
      tags: ["binance", `${leverage}x`, killzoneTag(fields.entryTime)],
      notes: tripNote(trip, leverage),
      rating: null,
      emotion: "",
      image: null,
    });
    added++;
  }
  return { trades: out, added, updated, linked };
}

let running: Promise<SyncResult> | null = null;

/** One sync; a second call while one runs gets the same result. */
export function syncBinance(dir: string, api: BinanceReader = binanceReader(), config: SyncConfig = syncConfig(), now = Date.now()): Promise<SyncResult> {
  running ??= (async () => {
    const state = await readSyncState(dir);
    const [leverageBySymbol, wallet] = await Promise.all([
      Promise.all(config.symbols.map(async (s) => [s, (await api.leverage(s)) ?? 20] as const)),
      api.walletUSDT(),
    ]);
    const all: { trip: RoundTrip; leverage: number }[] = [];
    let fillCount = 0;
    for (const [symbol, leverage] of leverageBySymbol) {
      const start = state.resumeFrom[symbol] ?? config.since;
      const fills = await readFills(api, symbol, start, now);
      fillCount += fills.length;
      const trips = roundTrips(fills);
      addFunding(trips, await readFunding(api, symbol, start, now));
      for (const trip of trips) all.push({ trip, leverage });
      const openTrips = trips.filter((t) => t.closeTime == null);
      const lastFill = fills.reduce((m, f) => Math.max(m, f.time), start - 1);
      state.resumeFrom[symbol] = openTrips.length ? Math.min(...openTrips.map((t) => t.openTime)) : lastFill + 1;
    }
    const merged = await updateTrades(dir, (trades) => {
      const m = mergeTrips(trades, all, wallet, now);
      return { trades: m.trades, result: m };
    });
    state.lastSync = now;
    await writeSyncState(dir, state);
    return {
      fills: fillCount,
      added: merged.added,
      updated: merged.updated,
      linked: merged.linked,
      open: all.filter((a) => a.trip.closeTime == null).length,
      lastSync: now,
    };
  })().finally(() => {
    running = null;
  });
  return running;
}
