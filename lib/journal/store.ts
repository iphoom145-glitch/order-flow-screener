// ============================================================
// TRADING JOURNAL — storage on the server (Node only)
//   <ORDERFLOW_JOURNAL_DIR>/trades.json       every trade, written atomically
//   <ORDERFLOW_JOURNAL_DIR>/trades.prev.json  the file before the last write
//   <ORDERFLOW_JOURNAL_DIR>/images/<id>.png   chart snapshot of a trade
// Writes go one at a time. Trades are checked here, whatever the page sent.
// ============================================================

import { promises as fs } from "node:fs";
import path from "node:path";
import { positionProblem, TRADE_STATUSES, type JournalTrade, type TradeStatus } from "./types";

export function journalDir(): string | null {
  return process.env.ORDERFLOW_JOURNAL_DIR?.trim() || null;
}

const FILE = "trades.json";
const PREVIOUS = "trades.prev.json";
const IMAGES = "images";
export const ID_PATTERN = /^t-[a-z0-9]{1,16}-[a-z0-9]{4,12}$/;
export const IMAGE_PATTERN = /^t-[a-z0-9]{1,16}-[a-z0-9]{4,12}\.png$/;
export const MAX_IMAGE_BYTES = 6 * 1024 * 1024;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export function newTradeId(now = Date.now()): string {
  return `t-${now.toString(36)}-${Math.random().toString(36).slice(2, 8).padEnd(4, "0")}`;
}

interface JournalFile {
  version: 1;
  trades: JournalTrade[];
}

export async function readTrades(dir: string): Promise<JournalTrade[]> {
  let text: string;
  try {
    text = await fs.readFile(path.join(dir, FILE), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const parsed = JSON.parse(text) as Partial<JournalFile>;
  return Array.isArray(parsed.trades) ? parsed.trades : [];
}

async function writeTrades(dir: string, trades: JournalTrade[]): Promise<void> {
  await fs.mkdir(dir, { recursive: true });
  const file = path.join(dir, FILE);
  const tmp = `${file}.${process.pid}.tmp`;
  const body: JournalFile = { version: 1, trades };
  await fs.writeFile(tmp, JSON.stringify(body, null, 1), "utf8");
  await fs.copyFile(file, path.join(dir, PREVIOUS)).catch(() => undefined); // none yet on the first write
  await fs.rename(tmp, file);
}

// One write at a time, so two saves cannot drop each other's trade.
let queue: Promise<unknown> = Promise.resolve();
function serialized<T>(job: () => Promise<T>): Promise<T> {
  const run = queue.then(job, job);
  queue = run.catch(() => undefined);
  return run;
}

const text = (v: unknown, max: number) => (typeof v === "string" ? v.trim().slice(0, max) : "");

/** A trade as the page sent it, checked; or the reason it is not one. */
export function checkTrade(input: unknown): { trade: Omit<JournalTrade, "id" | "createdAt" | "updatedAt" | "image" | "externalId"> } | { error: string } {
  const t = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
  const side = t.side === "long" || t.side === "short" ? t.side : null;
  if (!side) return { error: "side must be long or short" };
  const symbol = text(t.symbol, 40);
  if (!/^[A-Za-z0-9:._/-]{1,40}$/.test(symbol)) return { error: "bad symbol" };
  const short = (v: unknown) => {
    const s = text(v, 40);
    return /^[A-Za-z0-9._-]{0,40}$/.test(s) ? s : "";
  };
  const entry = Number(t.entry), stop = Number(t.stop), target = Number(t.target);
  const problem = positionProblem(side, entry, stop, target);
  if (problem) return { error: problem };
  const entryTime = Number(t.entryTime);
  if (!(entryTime > 0)) return { error: "bad entry time" };
  const accountUSD = Number(t.accountUSD), riskPct = Number(t.riskPct), riskUSD = Number(t.riskUSD), feePct = Number(t.feePct);
  if (!(accountUSD >= 0) || !(riskPct >= 0 && riskPct <= 100) || !(riskUSD > 0) || !(feePct >= 0 && feePct <= 1)) {
    return { error: "account, risk % (0–100), risk $ (> 0) and fee % (0–1) must be numbers" };
  }
  const status = (TRADE_STATUSES as readonly string[]).includes(t.status as string) ? (t.status as TradeStatus) : null;
  if (!status) return { error: "bad status" };
  const exitPrice = t.exitPrice == null || t.exitPrice === "" ? null : Number(t.exitPrice);
  if (exitPrice !== null && !(exitPrice > 0)) return { error: "exit price must be above 0" };
  const exitTime = t.exitTime == null || t.exitTime === "" ? null : Number(t.exitTime);
  if (exitTime !== null && !(exitTime > 0)) return { error: "bad exit time" };
  const rating = t.rating == null || t.rating === "" ? null : Number(t.rating);
  if (rating !== null && !(Number.isInteger(rating) && rating >= 1 && rating <= 5)) return { error: "rating is 1 to 5" };
  const tags = Array.isArray(t.tags)
    ? [...new Set(t.tags.map((x) => text(x, 24)).filter(Boolean))].slice(0, 12)
    : [];
  return {
    trade: {
      symbol,
      venue: short(t.venue),
      marketType: short(t.marketType),
      timeframe: short(t.timeframe),
      side,
      entryTime,
      entry,
      stop,
      target,
      accountUSD,
      riskPct,
      riskUSD,
      feePct,
      status,
      exitPrice,
      exitTime,
      setup: text(t.setup, 80),
      tags,
      notes: text(t.notes, 5000),
      rating,
      emotion: text(t.emotion, 40),
    },
  };
}

/** PNG bytes from a `data:image/png;base64,…` URL; null when it is not one. */
export function pngFromDataUrl(dataUrl: unknown): Buffer | null {
  if (typeof dataUrl !== "string") return null;
  const match = /^data:image\/png;base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl);
  if (!match) return null;
  const bytes = Buffer.from(match[1], "base64");
  if (bytes.length > MAX_IMAGE_BYTES || bytes.length < PNG_SIGNATURE.length || !bytes.subarray(0, 8).equals(PNG_SIGNATURE)) return null;
  return bytes;
}

/** Add a trade (no id, or an id the journal does not have) or replace one; the snapshot, if given, too. */
export function saveTrade(dir: string, input: unknown, image: Buffer | null, now = Date.now()): Promise<JournalTrade | { error: string }> {
  return serialized(async () => {
    const checked = checkTrade(input);
    if ("error" in checked) return checked;
    const trades = await readTrades(dir);
    const id = (input as { id?: unknown }).id;
    const index = typeof id === "string" && ID_PATTERN.test(id) ? trades.findIndex((t) => t.id === id) : -1;
    const existing = index >= 0 ? trades[index] : null;
    const tradeId = existing?.id ?? newTradeId(now);
    let imageName = existing?.image ?? null;
    if (image) {
      imageName = `${tradeId}.png`;
      await fs.mkdir(path.join(dir, IMAGES), { recursive: true });
      await fs.writeFile(path.join(dir, IMAGES, imageName), image);
    }
    // The page never sends externalId: an edit keeps the link to the exchange position.
    const trade: JournalTrade = { ...checked.trade, id: tradeId, createdAt: existing?.createdAt ?? now, updatedAt: now, image: imageName, externalId: existing?.externalId ?? null };
    if (existing) trades[index] = trade;
    else trades.push(trade);
    await writeTrades(dir, trades);
    return trade;
  });
}

/** Read, change and write every trade in one go, in turn with the other writes (used by the exchange sync). */
export function updateTrades<T>(dir: string, change: (trades: JournalTrade[]) => { trades: JournalTrade[]; result: T }): Promise<T> {
  return serialized(async () => {
    const { trades, result } = change(await readTrades(dir));
    await writeTrades(dir, trades);
    return result;
  });
}

export function deleteTrade(dir: string, id: string): Promise<boolean> {
  return serialized(async () => {
    if (!ID_PATTERN.test(id)) return false;
    const trades = await readTrades(dir);
    const trade = trades.find((t) => t.id === id);
    if (!trade) return false;
    await writeTrades(dir, trades.filter((t) => t.id !== id));
    if (trade.image && IMAGE_PATTERN.test(trade.image)) await fs.rm(path.join(dir, IMAGES, trade.image), { force: true });
    return true;
  });
}

export async function readImage(dir: string, name: string): Promise<Buffer | null> {
  if (!IMAGE_PATTERN.test(name)) return null;
  try {
    return await fs.readFile(path.join(dir, IMAGES, name));
  } catch {
    return null;
  }
}
