// ============================================================
// CANDLE ARCHIVE (Node only: the headless exporter and the API route)
// Recorded minutes as JSON lines, one file per UTC day and stream:
//
//   <dir>/<SYMBOL>/<venues key>-t<tick>/<YYYY-MM-DD>.jsonl
//
// A minute is appended when it closes and again if a late print amends it;
// when reading, the last full copy wins. Day files older than the retention
// are deleted, so the folder holds a rolling window (7 days by default).
// With 0 days nothing is deleted: the exporter's research archive keeps
// every day (see ORDERFLOW_ARCHIVE_DIR), and also uses this class for its
// one line per minute of flow (lib/export/minuteArchive.ts).
// ============================================================

import { appendFile, mkdir, open, readFile, readdir, rm } from "node:fs/promises";
import path from "node:path";
import { encodeCandle, isCandleRecord, streamName, type CandleRecord } from "./candleHistory";
import type { FootprintCandle } from "@/lib/types/market";

export const DAY_MS = 86_400_000;
export const DEFAULT_RETENTION_DAYS = 7;

const DAY_FILE = /^(\d{4}-\d{2}-\d{2})\.jsonl$/;
const dayName = (time: number): string => new Date(time).toISOString().slice(0, 10);

/** The archive folder (ORDERFLOW_CHART_DIR), or null when history is off. */
export function chartDir(): string | null {
  return process.env.ORDERFLOW_CHART_DIR?.trim() || null;
}

/** Days to keep (ORDERFLOW_CHART_DAYS, 1–90, default 7). */
export function retentionDays(value = process.env.ORDERFLOW_CHART_DAYS): number {
  const days = Number(value);
  return Number.isFinite(days) && days >= 1 && days <= 90 ? Math.floor(days) : DEFAULT_RETENTION_DAYS;
}

async function entries(dir: string, folders: boolean): Promise<string[]> {
  try {
    return (await readdir(dir, { withFileTypes: true }))
      .filter((entry) => (folders ? entry.isDirectory() : entry.isFile()))
      .map((entry) => entry.name);
  } catch {
    return [];
  }
}

/** Every day file under `dir`, with the UTC start of its day. */
async function dayFiles(dir: string): Promise<{ file: string; dayStart: number }[]> {
  const found: { file: string; dayStart: number }[] = [];
  for (const symbol of await entries(dir, true)) {
    for (const stream of await entries(path.join(dir, symbol), true)) {
      const folder = path.join(dir, symbol, stream);
      for (const name of await entries(folder, false)) {
        const match = DAY_FILE.exec(name);
        if (match) found.push({ file: path.join(folder, name), dayStart: Date.parse(`${match[1]}T00:00:00Z`) });
      }
    }
  }
  return found;
}

/** A line of a day file: `t` (ms, UTC) picks the day. */
export interface DayRecord {
  t: number;
}

/** False when the file's last line was cut short (a crash during a write); a missing or empty file is fine. */
async function endsWithNewline(file: string): Promise<boolean> {
  let handle;
  try {
    handle = await open(file, "r");
  } catch {
    return true;
  }
  try {
    const { size } = await handle.stat();
    if (size === 0) return true;
    const last = Buffer.alloc(1);
    await handle.read(last, 0, 1, size - 1);
    return last[0] === 0x0a;
  } finally {
    await handle.close();
  }
}

export class CandleArchive {
  private queue: Promise<unknown> = Promise.resolve();
  private prunedOn = "";
  /** Day files this archive has written to: they end with a whole line. */
  private clean = new Set<string>();

  /** `days`: day files to keep; 0 keeps them all. */
  constructor(readonly dir: string, readonly days = DEFAULT_RETENTION_DAYS) {}

  /** Appends one minute. Writes happen in order; old files are pruned once a day. */
  append(stream: string, record: CandleRecord | DayRecord): Promise<void> {
    return this.appendMany(stream, [record]);
  }

  /**
   * Appends records in order, with one write per day file they fall in. A
   * line left cut short by a crash is ended first, so it costs only itself.
   */
  appendMany(stream: string, records: readonly DayRecord[]): Promise<void> {
    const run = async () => {
      if (!records.length) return;
      const folder = path.join(this.dir, stream);
      await mkdir(folder, { recursive: true });
      const write = async (day: string, lines: string) => {
        const file = path.join(folder, `${day}.jsonl`);
        if (!this.clean.has(file)) {
          if (!(await endsWithNewline(file))) lines = `\n${lines}`;
          this.clean.add(file);
        }
        await appendFile(file, lines, "utf8");
      };
      let day = dayName(records[0].t);
      let lines = "";
      for (const record of records) {
        const name = dayName(record.t);
        if (name !== day) {
          await write(day, lines);
          day = name;
          lines = "";
        }
        lines += `${JSON.stringify(record)}\n`;
      }
      await write(day, lines);
      const today = dayName(Date.now());
      if (this.days > 0 && today !== this.prunedOn) {
        this.prunedOn = today;
        await this.prune(Date.now());
      }
    };
    const next = this.queue.then(run, run);
    this.queue = next.catch(() => {});
    return next;
  }

  /** Deletes the day files that ended before the retention window; returns how many. */
  async prune(now: number): Promise<number> {
    if (this.days <= 0) return 0;
    const cutoff = now - this.days * DAY_MS;
    let removed = 0;
    for (const { file, dayStart } of await dayFiles(this.dir)) {
      if (dayStart + DAY_MS <= cutoff) {
        await rm(file, { force: true });
        removed++;
      }
    }
    return removed;
  }
}

/**
 * Minutes of one stream that opened in [from, to), oldest first. A minute
 * written more than once keeps its last full copy (a partial copy only when
 * there is no full one). Lines that do not parse are skipped.
 */
export async function readMinutes(dir: string, stream: string, from: number, to: number): Promise<CandleRecord[]> {
  const folder = path.join(dir, stream);
  const best = new Map<number, CandleRecord>();
  for (let day = Math.floor(from / DAY_MS) * DAY_MS; day < to; day += DAY_MS) {
    let text: string;
    try {
      text = await readFile(path.join(folder, `${dayName(day)}.jsonl`), "utf8");
    } catch {
      continue;
    }
    for (const line of text.split("\n")) {
      if (!line) continue;
      let record: unknown;
      try {
        record = JSON.parse(line);
      } catch {
        continue;
      }
      if (!isCandleRecord(record) || record.t < from || record.t >= to) continue;
      const held = best.get(record.t);
      if (!held || !record.p || held.p) best.set(record.t, record);
    }
  }
  return [...best.values()].sort((a, b) => a.t - b.t);
}

/**
 * `t` of the last line that parses in the newest day file of `stream`
 * (an older file when the newest has none), or null for an empty stream.
 */
export async function lastRecordTime(dir: string, stream: string): Promise<number | null> {
  const folder = path.join(dir, stream);
  const days = (await entries(folder, false)).filter((name) => DAY_FILE.test(name)).sort().reverse();
  for (const name of days) {
    const lines = (await readFile(path.join(folder, name), "utf8")).split("\n");
    for (let i = lines.length - 1; i >= 0; i--) {
      if (!lines[i]) continue;
      try {
        const t = (JSON.parse(lines[i]) as { t?: unknown }).t;
        if (typeof t === "number" && Number.isFinite(t)) return t;
      } catch {
        // a line cut short by a crash: look at the one before
      }
    }
  }
  return null;
}

export interface RecorderOptions {
  /** Minutes that opened before this time are marked partial (the venues were still connecting). */
  startedAt: number;
  /** A closed minute is first written this long after it closed. */
  settleMs?: number;
  onError?: (error: unknown) => void;
}

/**
 * Writes each finished 1m candle at most twice: `settleMs` after it closed,
 * and once more when the next minute closes if late prints amended it in
 * between (until then it can still change; after that it cannot).
 */
export class CandleRecorder {
  private pending: {
    candle: FootprintCandle;
    tick: number;
    written: boolean;
    changed: boolean;
    timer: ReturnType<typeof setTimeout> | null;
  } | null = null;
  private readonly settleMs: number;

  constructor(
    private readonly archive: CandleArchive,
    private readonly symbol: string,
    private readonly venuesKey: string,
    private readonly options: RecorderOptions
  ) {
    this.settleMs = options.settleMs ?? 10_000;
  }

  /** The store closed `candle`, or amended the newest closed one. */
  onCandle(candle: FootprintCandle, tick: number): void {
    const pending = this.pending;
    if (pending && pending.candle.openTime === candle.openTime) {
      pending.candle = candle;
      pending.tick = tick;
      if (pending.written) pending.changed = true;
      return;
    }
    // A newer minute: the waiting one is final now.
    if (pending) void this.flush();
    const next = { candle, tick, written: false, changed: false, timer: null as ReturnType<typeof setTimeout> | null };
    next.timer = setTimeout(() => {
      next.timer = null;
      if (this.pending !== next) return;
      next.written = true;
      void this.write(next.candle, next.tick);
    }, this.settleMs);
    this.pending = next;
  }

  /** Writes the waiting minute if it was not written yet or changed since (also on shutdown). */
  async flush(): Promise<void> {
    const pending = this.pending;
    if (!pending) return;
    this.pending = null;
    if (pending.timer) clearTimeout(pending.timer);
    if (!pending.written || pending.changed) await this.write(pending.candle, pending.tick);
  }

  private async write(candle: FootprintCandle, tick: number): Promise<void> {
    const record = encodeCandle(candle, candle.openTime < this.options.startedAt);
    try {
      await this.archive.append(streamName(this.symbol, this.venuesKey, tick), record);
    } catch (error) {
      this.options.onError?.(error);
    }
  }
}
