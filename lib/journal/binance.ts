// ============================================================
// TRADING JOURNAL — Binance USDⓈ-M fills into journal trades (pure, no I/O)
// A round trip runs from a flat position to flat again; its fills give the
// entry and exit (volume-weighted), the realized PnL, fees and funding.
// The sync itself (keys, requests, the journal file) is in binanceSync.ts.
// ============================================================

import { statusFromResult, tradeResult, type JournalTrade, type TradeSide } from "./types";

/** One fill, as GET /fapi/v1/userTrades gives it (numbers already parsed). */
export interface BinanceFill {
  id: number;
  orderId: number;
  symbol: string;
  time: number;
  side: "BUY" | "SELL";
  /** BOTH in one-way mode; LONG or SHORT in hedge mode. */
  positionSide: "BOTH" | "LONG" | "SHORT";
  price: number;
  qty: number;
  realizedPnl: number;
  commission: number;
  commissionAsset: string;
}

export interface RoundTrip {
  symbol: string;
  side: TradeSide;
  /** Id of the fill that opened it: the trip's lasting key. */
  firstFillId: number;
  openTime: number;
  /** Time of the fill that made it flat; null while it is open. */
  closeTime: number | null;
  openQty: number;
  openNotional: number;
  closeQty: number;
  closeNotional: number;
  maxQty: number;
  realizedPnl: number;
  /** Commission in the quote asset (USDT/USDC). */
  commission: number;
  /** Commission paid in another asset (BNB), not counted in the money result. */
  otherCommission: Record<string, number>;
  funding: number;
  fills: number;
}

const EPS = 1e-9;
/** Quantities to 10 decimals, so 0.03 − 0.01 is 0.02 and not 0.019999999999999997. */
const q = (v: number) => Math.round(v * 1e10) / 1e10;
const QUOTES = new Set(["USDT", "USDC", "FDUSD", "BUSD"]);

function newTrip(f: BinanceFill, side: TradeSide): RoundTrip {
  return {
    symbol: f.symbol, side, firstFillId: f.id, openTime: f.time, closeTime: null,
    openQty: 0, openNotional: 0, closeQty: 0, closeNotional: 0, maxQty: 0,
    realizedPnl: 0, commission: 0, otherCommission: {}, funding: 0, fills: 0,
  };
}

function addCommission(trip: RoundTrip, f: BinanceFill, share: number) {
  const fee = f.commission * share;
  if (QUOTES.has(f.commissionAsset)) trip.commission += fee;
  else trip.otherCommission[f.commissionAsset] = (trip.otherCommission[f.commissionAsset] ?? 0) + fee;
}

/**
 * Round trips from fills of one symbol. One-way mode (BOTH) and hedge mode
 * (LONG / SHORT legs) are both handled; a fill that flips a one-way position
 * closes one trip and opens the next, its fee split by quantity.
 */
export function roundTrips(fills: readonly BinanceFill[]): RoundTrip[] {
  const sorted = [...fills].sort((a, b) => a.time - b.time || a.id - b.id);
  const done: RoundTrip[] = [];
  const open = new Map<string, { trip: RoundTrip; pos: number }>();

  for (const f of sorted) {
    const key = `${f.symbol}|${f.positionSide}`;
    const signed = f.side === "BUY" ? f.qty : -f.qty;
    let remaining = f.qty;
    let current = open.get(key);

    if (current && Math.abs(current.pos) > EPS && Math.sign(signed) !== Math.sign(current.pos)) {
      // Reducing (or flipping): close up to what is held.
      const closing = Math.min(remaining, Math.abs(current.pos));
      const share = closing / f.qty;
      const { trip } = current;
      trip.closeQty = q(trip.closeQty + closing);
      trip.closeNotional += closing * f.price;
      trip.realizedPnl += f.realizedPnl; // Binance books all of it on the closing part
      addCommission(trip, f, share);
      trip.fills++;
      current.pos = q(current.pos + Math.sign(signed) * closing);
      remaining = q(remaining - closing);
      if (Math.abs(current.pos) <= EPS) {
        trip.closeTime = f.time;
        done.push(trip);
        open.delete(key);
        current = undefined;
      }
      if (remaining <= EPS) continue;
      // A hedge-mode leg cannot flip; what is left of a one-way fill opens the next trip.
      if (f.positionSide !== "BOTH") continue;
    }

    // Opening or adding.
    if (!current) {
      const side: TradeSide = f.positionSide === "LONG" ? "long" : f.positionSide === "SHORT" ? "short" : signed > 0 ? "long" : "short";
      current = { trip: newTrip(f, side), pos: 0 };
      open.set(key, current);
    }
    const { trip } = current;
    trip.openQty = q(trip.openQty + remaining);
    trip.openNotional += remaining * f.price;
    addCommission(trip, f, remaining / f.qty);
    trip.fills++;
    current.pos = q(current.pos + Math.sign(signed) * remaining);
    trip.maxQty = Math.max(trip.maxQty, Math.abs(current.pos));
  }

  return [...done, ...[...open.values()].map((o) => o.trip)].sort((a, b) => a.openTime - b.openTime);
}

/** Funding payments (time, money) put on the trip that was open at that time. */
export function addFunding(trips: RoundTrip[], funding: readonly { symbol: string; time: number; income: number }[]) {
  for (const p of funding) {
    const trip = trips.find((t) => t.symbol === p.symbol && t.openTime <= p.time && (t.closeTime == null || p.time <= t.closeTime));
    if (trip) trip.funding += p.income;
  }
}

export const externalIdOf = (trip: Pick<RoundTrip, "symbol" | "firstFillId">) => `bn:${trip.symbol}:${trip.firstFillId}`;

export interface TripNumbers {
  entry: number;
  exitPrice: number | null;
  /** Quantity the journal sizes the trade by: the closed quantity, or what is held while open. */
  qty: number;
  /** Realized − commission + funding. */
  netPnl: number;
}

export function tripNumbers(t: RoundTrip): TripNumbers {
  const entry = t.openNotional / t.openQty;
  const closed = t.closeTime != null;
  return {
    entry,
    exitPrice: closed ? t.closeNotional / t.closeQty : null,
    qty: closed ? t.closeQty : t.openQty - t.closeQty,
    netPnl: t.realizedPnl - t.commission + t.funding,
  };
}

/** Exchange-side fields of a journal trade for this trip. */
export type SyncedFields = Pick<
  JournalTrade,
  "symbol" | "side" | "entryTime" | "entry" | "stop" | "target" | "riskUSD" | "feePct" | "status" | "exitPrice" | "exitTime" | "externalId"
>;

const round = (v: number, digits: number) => Number(v.toFixed(digits));

/**
 * The journal's view of a trip. No stop is known from fills, so unless the
 * trade already has a real one (`stop`), the stop is put at the liquidation
 * distance of `leverage` (entry ÷ leverage): the risk is then the margin and
 * R equals the exchange's ROI. The target mirrors it. `feePct` is solved so
 * the journal's PnL equals the exchange's net result.
 */
export function syncedFields(t: RoundTrip, leverage: number, stop?: number | null): SyncedFields {
  const { entry, exitPrice, qty, netPnl } = tripNumbers(t);
  const sign = t.side === "long" ? 1 : -1;
  const realStop = stop != null && (t.side === "long" ? stop < entry : stop > entry) ? stop : null;
  const distance = realStop != null ? Math.abs(entry - realStop) : entry / Math.max(1, leverage);
  const stopPrice = realStop ?? entry - sign * distance;
  let feePct = 0;
  if (exitPrice != null && qty > 0) {
    const gross = qty * sign * (exitPrice - entry);
    feePct = ((gross - netPnl) / (qty * (entry + exitPrice))) * 100;
    feePct = Math.min(1, Math.max(0, feePct)); // funding received can exceed the fees; the journal takes no negative fee
  }
  const fields: SyncedFields = {
    symbol: t.symbol,
    side: t.side,
    entryTime: t.openTime,
    entry: round(entry, 8),
    stop: round(stopPrice, 8),
    target: round(entry + sign * distance, 8),
    riskUSD: round(qty * distance, 8),
    feePct: round(feePct, 8),
    status: "open",
    exitPrice: exitPrice == null ? null : round(exitPrice, 8),
    exitTime: t.closeTime,
    externalId: externalIdOf(t),
  };
  if (exitPrice != null) {
    const result = tradeResult(fields);
    if (result) fields.status = statusFromResult(result);
  }
  return fields;
}

/** A sync note: what the exchange says, so the numbers can be checked. */
export function tripNote(t: RoundTrip, leverage: number): string {
  const { netPnl } = tripNumbers(t);
  const other = Object.entries(t.otherCommission).map(([asset, v]) => ` + ${v.toPrecision(3)} ${asset} fee (not in PnL)`).join("");
  return (
    `Binance sync: net ${netPnl >= 0 ? "+" : ""}${netPnl.toFixed(2)} USDT = realized ${t.realizedPnl.toFixed(2)} − fees ${t.commission.toFixed(2)}` +
    ` + funding ${t.funding.toFixed(2)}${other}; ${t.fills} fills, max ${t.maxQty} ${t.symbol.replace(/USDT$|USDC$/, "")}, ${leverage}x.` +
    ` Stop/target are placeholders at the liquidation distance until you set a real stop.`
  );
}

/** Same position recorded by hand or by an import: same symbol and side, entry within 0.02%, opened within a day. */
export function samePosition(trade: JournalTrade, f: SyncedFields): boolean {
  if (trade.externalId || trade.symbol !== f.symbol || trade.side !== f.side) return false;
  const near = (a: number, b: number) => Math.abs(a - b) / b < 2e-4;
  if (!near(trade.entry, f.entry)) return false;
  if (Math.abs(trade.entryTime - f.entryTime) > 86_400_000) return false;
  if (f.exitPrice != null && trade.exitPrice != null && !near(trade.exitPrice, f.exitPrice)) return false;
  return true;
}
