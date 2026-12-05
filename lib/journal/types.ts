// ============================================================
// TRADING JOURNAL — shared types and the position arithmetic
// A trade is planned on the journal's chart (entry, stop, target), checked
// and confirmed in the edit window, then saved by the server
// (lib/journal/store.ts) as one JSON file in ORDERFLOW_JOURNAL_DIR.
// ============================================================

export type TradeSide = "long" | "short";
export const TRADE_STATUSES = ["planned", "open", "win", "loss", "breakeven", "cancelled"] as const;
export type TradeStatus = (typeof TRADE_STATUSES)[number];

export const STATUS_LABEL: Record<TradeStatus, string> = {
  planned: "Planned",
  open: "Open",
  win: "Win",
  loss: "Loss",
  breakeven: "Breakeven",
  cancelled: "Cancelled",
};

export interface JournalTrade {
  id: string;
  createdAt: number;
  updatedAt: number;
  symbol: string;
  /** The chart's source when the trade was planned, e.g. "all-perps" or "bybit-futures". */
  venue: string;
  marketType: string;
  timeframe: string;
  side: TradeSide;
  /** Open time of the candle the entry was placed on, ms. */
  entryTime: number;
  entry: number;
  stop: number;
  target: number;
  accountUSD: number;
  /** Risk as a share of the account, in percent. */
  riskPct: number;
  /** Money lost at the stop (before fees); the size follows from it. */
  riskUSD: number;
  /** Fee per side, percent of notional. */
  feePct: number;
  status: TradeStatus;
  exitPrice: number | null;
  exitTime: number | null;
  setup: string;
  tags: string[];
  notes: string;
  /** 1–5, or null. */
  rating: number | null;
  emotion: string;
  /** File name of the chart snapshot in the journal folder, or null. */
  image: string | null;
  /** The exchange position this trade was synced from, e.g. "bn:BTCUSDT:123456"; set only by a sync. */
  externalId?: string | null;
}

export interface PositionNumbers {
  stopDistance: number;
  stopPct: number;
  targetDistance: number;
  targetPct: number;
  /** Reward to risk, by price distance. */
  rr: number;
  /** Base quantity that loses `riskUSD` at the stop. */
  qty: number;
  notionalUSD: number;
  /** Gross money made at the target. */
  rewardUSD: number;
  riskUSD: number;
}

/** Why the prices do not make a position on that side; null when they do. */
export function positionProblem(side: TradeSide, entry: number, stop: number, target: number): string | null {
  if (![entry, stop, target].every((v) => Number.isFinite(v) && v > 0)) return "Entry, stop and target must be prices above 0";
  if (side === "long" && !(stop < entry && entry < target)) return "A long needs stop < entry < target";
  if (side === "short" && !(target < entry && entry < stop)) return "A short needs target < entry < stop";
  return null;
}

/** Size and distances: qty = risk ÷ stop distance (what the stop would lose, before fees). */
export function positionNumbers(entry: number, stop: number, target: number, riskUSD: number): PositionNumbers {
  const stopDistance = Math.abs(entry - stop);
  const targetDistance = Math.abs(target - entry);
  const qty = stopDistance > 0 && riskUSD > 0 ? riskUSD / stopDistance : 0;
  return {
    stopDistance,
    stopPct: entry > 0 ? (stopDistance / entry) * 100 : 0,
    targetDistance,
    targetPct: entry > 0 ? (targetDistance / entry) * 100 : 0,
    rr: stopDistance > 0 ? targetDistance / stopDistance : 0,
    qty,
    notionalUSD: qty * entry,
    rewardUSD: qty * targetDistance,
    riskUSD: stopDistance > 0 ? riskUSD : 0,
  };
}

export interface TradeResult {
  /** Net of fees. */
  pnlUSD: number;
  feesUSD: number;
  /** pnl ÷ planned risk. */
  r: number;
}

/** Result of a trade with an exit price; null while it has none. */
export function tradeResult(t: Pick<JournalTrade, "side" | "entry" | "stop" | "target" | "riskUSD" | "feePct" | "exitPrice">): TradeResult | null {
  if (t.exitPrice == null || !(t.exitPrice > 0)) return null;
  const { qty } = positionNumbers(t.entry, t.stop, t.target, t.riskUSD);
  if (!(qty > 0)) return null;
  const move = t.side === "long" ? t.exitPrice - t.entry : t.entry - t.exitPrice;
  const feesUSD = qty * (t.entry + t.exitPrice) * (t.feePct / 100);
  const pnlUSD = qty * move - feesUSD;
  return { pnlUSD, feesUSD, r: t.riskUSD > 0 ? pnlUSD / t.riskUSD : 0 };
}

export interface JournalSummary {
  trades: number;
  closed: number;
  wins: number;
  losses: number;
  /** Percent of closed trades with a positive result. */
  winRate: number;
  totalR: number;
  avgR: number;
  pnlUSD: number;
  /** Gross wins ÷ gross losses (Infinity with no losses). */
  profitFactor: number;
}

/** Closed trades are those with an exit price that are not cancelled. */
export function summarizeJournal(trades: readonly JournalTrade[]): JournalSummary {
  let closed = 0, wins = 0, losses = 0, totalR = 0, pnlUSD = 0, won = 0, lost = 0;
  for (const t of trades) {
    if (t.status === "cancelled") continue;
    const result = tradeResult(t);
    if (!result) continue;
    closed++;
    totalR += result.r;
    pnlUSD += result.pnlUSD;
    if (result.pnlUSD > 0) {
      wins++;
      won += result.pnlUSD;
    } else if (result.pnlUSD < 0) {
      losses++;
      lost -= result.pnlUSD;
    }
  }
  return {
    trades: trades.length,
    closed,
    wins,
    losses,
    winRate: closed ? (wins / closed) * 100 : 0,
    totalR,
    avgR: closed ? totalR / closed : 0,
    pnlUSD,
    profitFactor: lost > 0 ? won / lost : won > 0 ? Infinity : 0,
  };
}

/** Status a closed trade gets from its result. */
export function statusFromResult(result: TradeResult): TradeStatus {
  if (Math.abs(result.r) < 0.05) return "breakeven";
  return result.pnlUSD > 0 ? "win" : "loss";
}
