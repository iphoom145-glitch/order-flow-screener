// ============================================================
// HEADLESS ORDERFLOW EXPORTER
// The dashboard's snapshot exporter as a Node service: no browser, no
// web server. It keeps its own background session on every perpetual
// venue and writes <ORDERFLOW_EXPORT_DIR>/<symbol>.json every interval.
// Meant for a container with a restart policy (see compose.yaml); it
// exits when nothing has been written for a while so it gets restarted.
//
//   npm run build:exporter && npm run start:exporter
//
// Environment:
//   ORDERFLOW_EXPORT_DIR           folder for the file (default Z:\Daily brief\orderflow)
//   ORDERFLOW_EXPORT_SYMBOL        default BTCUSDT
//   ORDERFLOW_EXPORT_INTERVAL_MS   default 60000
//   ORDERFLOW_STATE_DIR            folder for the history kept across restarts (unset: none)
//   ORDERFLOW_WRITER_ID            stable name of this writer (default the host name)
//   ORDERFLOW_CHART_DIR            folder for the chart's finished 1m candles (unset: none)
//   ORDERFLOW_CHART_DAYS           days of them to keep, oldest deleted first (default 7)
//   ORDERFLOW_ARCHIVE_DIR          research archive, nothing deleted (unset: none):
//                                  <dir>/chart/  the same finished 1m candles
//                                  <dir>/flow/<SYMBOL>/<day>.jsonl  one line per minute
//                                  (lib/export/minuteArchive.ts)
// ============================================================

import os from "node:os";
import path from "node:path";
import { venuesForSelection } from "@/lib/adapters/capabilities";
import { MinuteRecorder } from "@/lib/export/minuteArchive";
import { installApiShim } from "@/lib/export/nodeRuntime";
import { OrderflowExporter, type DeliverResult } from "@/lib/export/orderflowExporter";
import { WRITER_PRIORITY, claimWriter, exportDir, writeFileAtomic } from "@/lib/export/snapshotWriter";
import { loadState, saveState, stateFileName } from "@/lib/export/stateStore";
import { CandleArchive, CandleRecorder, chartDir, retentionDays } from "@/lib/history/candleArchive";
import { venueSetKey, watchFinishedCandles } from "@/lib/history/candleHistory";

/** Restart (by exiting) when no file has been written for this long. */
const STALL_LIMIT_MS = 5 * 60_000;
/** Shutdown must not outlast Docker's stop grace period. */
const SHUTDOWN_LIMIT_MS = 8_000;
/** Venues take a few seconds to connect; candles that open before that are marked partial. */
const CONNECT_GRACE_MS = 15_000;
/** How often the minute archive looks for a finished minute to write. */
const ARCHIVE_TICK_MS = 5_000;
/** A failing archive (say, the host folder went away) warns once per kind in this long. */
const ARCHIVE_WARN_EVERY_MS = 10 * 60_000;

const log = (message: string) => console.log(`${new Date().toISOString()} [orderflow-exporter] ${message}`);
const warn = (message: string) => console.error(`${new Date().toISOString()} [orderflow-exporter] ${message}`);
const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

const warnedAt = new Map<string, number>();
function warnSometimes(kind: string, message: string): void {
  const now = Date.now();
  if (now - (warnedAt.get(kind) ?? -Infinity) < ARCHIVE_WARN_EVERY_MS) return;
  warnedAt.set(kind, now);
  warn(`${message} (further ${kind} warnings muted for ${ARCHIVE_WARN_EVERY_MS / 60_000} min)`);
}

installApiShim();

const symbol = (process.env.ORDERFLOW_EXPORT_SYMBOL || "BTCUSDT").toUpperCase();
const intervalMs = Number(process.env.ORDERFLOW_EXPORT_INTERVAL_MS) || 60_000;
const dir = exportDir();
const stateDir = process.env.ORDERFLOW_STATE_DIR?.trim() || null;
const archiveDir = process.env.ORDERFLOW_ARCHIVE_DIR?.trim() || null;
const fileName = `${symbol}.json`;
// A fixed name: a container recreated by an update is still the same writer.
const writer = `service-${process.env.ORDERFLOW_WRITER_ID || os.hostname()}`.replace(/[^A-Za-z0-9-]/g, "-").slice(0, 64);

const startedAt = Date.now();
let lastWrittenAt = 0;
let written = 0;
let saving: Promise<void> | null = null;

async function deliver(_snapshot: unknown, body: string): Promise<DeliverResult> {
  if (!(await claimWriter(dir, fileName, writer, WRITER_PRIORITY.service))) return "standby";
  await writeFileAtomic(dir, fileName, body);
  lastWrittenAt = Date.now();
  written++;
  if (written === 1 || written % 60 === 0) log(`wrote ${fileName} (${Buffer.byteLength(body, "utf8")} bytes, ${written} writes)`);
  void persist();
  return "written";
}

const exporter = new OrderflowExporter({ symbol, intervalMs, deliver });

/** Save the recorded history; a failure is logged and tried again after the next export. */
function persist(): Promise<void> {
  if (!stateDir) return Promise.resolve();
  if (saving) return saving;
  saving = saveState(stateDir, stateFileName(symbol), exporter.exportState())
    .then(() => {})
    .catch((error: unknown) => warn(`saving the history failed: ${errorText(error)}`))
    .finally(() => {
      saving = null;
    });
  return saving;
}

async function main(): Promise<void> {
  /** When the history restored below was saved: the minutes since then were not recorded. */
  let savedAt: number | null = null;
  if (stateDir) {
    const state = await loadState(stateDir, stateFileName(symbol));
    const restored = exporter.importState(state);
    const saved = (state as { savedAt?: unknown } | null)?.savedAt;
    if (restored && typeof saved === "number") savedAt = saved;
    log(restored ? `restored ${restored} minutes of history from ${stateDir}` : `no usable history in ${stateDir}; starting fresh`);
  }
  exporter.start();
  log(`started: ${symbol} every ${Math.round(intervalMs / 1000)} s → ${dir}`);
  const connectedBy = Date.now() + CONNECT_GRACE_MS;
  const venuesKey = venueSetKey(venuesForSelection("all-perps", "perpetual", symbol));
  const candlesDir = chartDir();
  if (candlesDir) {
    const days = retentionDays();
    candleRecorders.push(
      new CandleRecorder(new CandleArchive(candlesDir, days), symbol, venuesKey, {
        startedAt: connectedBy,
        onError: (error) => warn(`recording a candle failed: ${errorText(error)}`),
      })
    );
    log(`recording finished 1m candles to ${candlesDir} (kept ${days} days)`);
  }
  if (archiveDir) {
    // The same candles again, never deleted, plus one line of flow per minute.
    candleRecorders.push(
      new CandleRecorder(new CandleArchive(path.join(archiveDir, "chart"), 0), symbol, venuesKey, {
        startedAt: connectedBy,
        onError: (error) => warnSometimes("chart archive", `archiving a candle failed: ${errorText(error)}`),
      })
    );
    const recorder = new MinuteRecorder(new CandleArchive(path.join(archiveDir, "flow"), 0), symbol, exporter, {
      gapFrom: savedAt ?? startedAt,
      gapTo: connectedBy,
      onError: (error) => warnSometimes("flow archive", `archiving a minute failed: ${errorText(error)}`),
    });
    const last = await recorder.resume(Date.now());
    minuteRecorder = recorder;
    minuteTimer = setInterval(() => void recorder.tick(Date.now()), ARCHIVE_TICK_MS);
    log(
      `archiving finished 1m candles and minute flow to ${archiveDir} (nothing deleted; flow ${
        last === null ? "starts with the minutes in memory" : `carries on after ${new Date(last).toISOString()}`
      })`
    );
  }
  if (candleRecorders.length) {
    watchFinishedCandles(exporter.store, (candle, tick) => {
      for (const recorder of candleRecorders) recorder.onCandle(candle, tick);
    });
  }
}

const candleRecorders: CandleRecorder[] = [];
let minuteRecorder: MinuteRecorder | null = null;
let minuteTimer: ReturnType<typeof setInterval> | null = null;

const watchdog = setInterval(() => {
  const idle = Date.now() - Math.max(lastWrittenAt, startedAt);
  if (idle > STALL_LIMIT_MS) {
    warn(`nothing written for ${Math.round(idle / 1000)} s; exiting so the service restarts`);
    process.exit(1);
  }
}, 30_000);

let stopping = false;
async function shutdown(signal: string): Promise<void> {
  if (stopping) return;
  stopping = true;
  log(`${signal}: shutting down`);
  clearInterval(watchdog);
  if (minuteTimer) clearInterval(minuteTimer);
  const deadline = setTimeout(() => process.exit(0), SHUTDOWN_LIMIT_MS);
  await saving?.catch(() => {}); // a save already running
  saving = null;
  await Promise.all([
    persist(), // the latest minutes
    ...candleRecorders.map((recorder) => recorder.flush()), // the last finished candle
    minuteRecorder?.flush(Date.now()), // the minutes that closed since the last tick
  ]);
  exporter.dispose();
  clearTimeout(deadline);
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("unhandledRejection", (reason) => console.error("[orderflow-exporter] unhandled rejection:", reason));
process.on("uncaughtException", (error) => {
  console.error("[orderflow-exporter] uncaught exception:", error);
  process.exit(1);
});

main().catch((error: unknown) => {
  console.error("[orderflow-exporter] could not start:", error);
  process.exit(1);
});
