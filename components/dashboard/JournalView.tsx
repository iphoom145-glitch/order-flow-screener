"use client";

import React, { useCallback, useMemo, useRef, useState } from "react";
import { useSessionStore } from "@/lib/session/SessionContext";
import { useBinanceSync, useJournal, type TradeInput } from "@/hooks/useJournal";
import { useKlineBars } from "@/hooks/useKlineBars";
import { KLINE_LABEL } from "@/lib/klines/types";
import { useJournalSettings, type JournalFilter } from "@/lib/journal/settingsStore";
import { positionNumbers, STATUS_LABEL, summarizeJournal, tradeResult, type JournalTrade, type TradeSide } from "@/lib/journal/types";
import { formatCompact } from "@/lib/format";
import { Icon } from "@/components/ui/Icons";
import { Button, EmptyState, Panel, Segmented } from "@/components/ui/Primitives";
import JournalChart, { type Draft } from "./JournalChart";
import TradeEditor from "./TradeEditor";

// ─── Journal ─────────────────────────────────────────────────────
// Plan on the chart (Long / Short, click the entry, drag stop and target),
// check every number in the edit window, confirm to save. The list keeps
// the trades with their results.

const FILTERS: readonly { value: JournalFilter; label: string }[] = [
  { value: "all", label: "All" },
  { value: "active", label: "Planned & open" },
  { value: "closed", label: "Closed" },
];

const two = (n: number) => String(n).padStart(2, "0");
const when = (t: number) => {
  const d = new Date(t);
  return `${two(d.getMonth() + 1)}/${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`;
};
const price = (v: number) => v.toLocaleString("en-US", { maximumFractionDigits: v >= 1000 ? 1 : v >= 1 ? 4 : 6 });
const signedUsd = (v: number) => `${v >= 0 ? "+" : "−"}$${formatCompact(Math.abs(v), 2)}`;

interface Editing {
  initial: TradeInput;
  image: string | null;
  isNew: boolean;
}

export default function JournalView() {
  const symbol = useSessionStore((s) => s.symbol);
  const venue = useSessionStore((s) => s.venue);
  const marketType = useSessionStore((s) => s.marketType);
  const timeframe = useSessionStore((s) => s.timeframe);
  const settings = useJournalSettings();
  const journal = useJournal();
  const binance = useBinanceSync(journal.reload);
  const history = useKlineBars();
  const riskUSD = (settings.accountUSD * settings.riskPct) / 100;

  // A position belongs to the market it was drawn on; another market starts clean.
  const market = `${symbol}|${venue}|${timeframe}`;
  const [draft, setDraft] = useState<(Draft & { market: string }) | null>(null);
  const active = draft && draft.market === market ? draft : null;
  const [placing, setPlacing] = useState<TradeSide | null>(null);
  const [editing, setEditing] = useState<Editing | null>(null);
  const snapshotRef = useRef<(() => string | null) | null>(null);

  const onDraftChange = useCallback((d: Draft) => setDraft({ ...d, market }), [market]);
  const onPlaced = useCallback(() => setPlacing(null), []);

  const review = () => {
    if (!active) return;
    setEditing({
      isNew: true,
      image: snapshotRef.current?.() ?? null,
      initial: {
        symbol,
        venue,
        marketType,
        timeframe,
        side: active.side,
        entryTime: active.entryTime,
        entry: active.entry,
        stop: active.stop,
        target: active.target,
        accountUSD: settings.accountUSD,
        riskPct: settings.riskPct,
        riskUSD,
        feePct: settings.feePct,
        status: "planned",
        exitPrice: null,
        exitTime: null,
        setup: "",
        tags: [],
        notes: "",
        rating: null,
        emotion: "",
      },
    });
  };

  const openTrade = (t: JournalTrade) =>
    setEditing({ isNew: false, image: t.image ? `/api/journal/image?name=${encodeURIComponent(t.image)}` : null, initial: { ...t } });

  const save = async (trade: TradeInput) => {
    if (!editing) return;
    await journal.save(trade, editing.isNew ? editing.image : null);
    if (editing.isNew) setDraft(null);
    setEditing(null);
  };

  const summary = useMemo(() => summarizeJournal(journal.trades), [journal.trades]);
  const shown = journal.trades.filter((t) =>
    settings.filter === "all" ? true : settings.filter === "active" ? t.status === "planned" || t.status === "open" : !(t.status === "planned" || t.status === "open")
  );
  const numbers = active ? positionNumbers(active.entry, active.stop, active.target, riskUSD) : null;

  const numberInput = (label: string, value: number, onChange: (v: number) => void, step: string, hint: string) => (
    <label className="journal-default" title={hint}>
      <span>{label}</span>
      <input type="number" step={step} value={value} onChange={(e) => onChange(Number(e.target.value))} />
    </label>
  );

  return (
    <div className="journal-view">
      <Panel
        title="Chart"
        subtitle={`${symbol} · ${timeframe} · ${venue} — from the Order Flow feed${
          history.source && history.bars.length ? `, history from ${KLINE_LABEL[history.source]} REST` : ""
        }`}
        icon={<Icon.Footprint />}
        className="journal-chart-panel"
        bodyClassName="journal-chart-body"
        actions={
          <div className="journal-actions">
            <Button className={`journal-side is-long${placing === "long" ? " is-active" : ""}`} onClick={() => setPlacing(placing === "long" ? null : "long")} data-hint="Then click the chart where you enter">
              <Icon.ArrowUp /> Long
            </Button>
            <Button className={`journal-side is-short${placing === "short" ? " is-active" : ""}`} onClick={() => setPlacing(placing === "short" ? null : "short")} data-hint="Then click the chart where you enter">
              <Icon.ArrowDown /> Short
            </Button>
            <Button onClick={() => setDraft(null)} disabled={!active}>Clear</Button>
            <Button className="journal-review" onClick={review} disabled={!active}>Review & save…</Button>
          </div>
        }
        footer={
          <div className="journal-defaults">
            {numberInput("Account $", settings.accountUSD, (v) => settings.update({ accountUSD: v }), "100", "Account size for new trades")}
            {numberInput("Risk %", settings.riskPct, (v) => settings.update({ riskPct: v }), "0.1", "Share of the account lost at the stop")}
            <span className="journal-risk">= ${formatCompact(riskUSD, 2)} at risk</span>
            {numberInput("Fee %", settings.feePct, (v) => settings.update({ feePct: v }), "0.01", "Fee per side, percent of notional")}
            {numberInput("New stop %", settings.stopPct, (v) => settings.update({ stopPct: v }), "0.1", "Where a new stop starts, from the entry")}
            {numberInput("New R:R", settings.rr, (v) => settings.update({ rr: v }), "0.5", "Where a new target starts, in stop distances")}
            {numbers && (
              <span className="journal-draft-numbers">
                R:R {numbers.rr.toFixed(2)} · Qty {numbers.qty.toPrecision(4)} · +${formatCompact(numbers.rewardUSD, 1)} / −${formatCompact(numbers.riskUSD, 1)}
              </span>
            )}
          </div>
        }
      >
        <JournalChart
          draft={active}
          onDraftChange={onDraftChange}
          placing={placing}
          onPlaced={onPlaced}
          riskUSD={riskUSD}
          stopPct={settings.stopPct}
          rr={settings.rr}
          snapshotRef={snapshotRef}
          history={history}
        />
      </Panel>

      <Panel
        title="Trades"
        subtitle={journal.status === "ready" ? `${journal.trades.length} saved` : undefined}
        icon={<Icon.History />}
        className="journal-list-panel"
        bodyClassName="journal-list-body"
        actions={
          <div className="journal-actions">
            {binance.configured && (
              <Button
                onClick={() => void binance.sync()}
                disabled={binance.syncing}
                data-hint={
                  binance.error
                    ? `Binance sync failed: ${binance.error}`
                    : `Read fills from Binance futures (read-only key), every minute while open${binance.lastSync ? ` · last ${when(binance.lastSync)}` : ""}`
                }
              >
                {binance.syncing ? "Syncing…" : binance.error ? "Binance ⚠" : "Sync Binance"}
              </Button>
            )}
            {binance.configured && binance.message && !binance.error && <span className="journal-sync-note">{binance.message}</span>}
            <Segmented value={settings.filter} onChange={(filter) => settings.update({ filter })} options={FILTERS} ariaLabel="Filter" />
          </div>
        }
      >
        <div className="journal-stats">
          <div><span>Closed</span><strong>{summary.closed}</strong></div>
          <div><span>Win rate</span><strong>{summary.closed ? `${summary.winRate.toFixed(0)}%` : "—"}</strong></div>
          <div><span>Avg R</span><strong>{summary.closed ? summary.avgR.toFixed(2) : "—"}</strong></div>
          <div><span>Total R</span><strong className={summary.totalR >= 0 ? "is-up" : "is-down"}>{summary.closed ? summary.totalR.toFixed(2) : "—"}</strong></div>
          <div><span>PnL</span><strong className={summary.pnlUSD >= 0 ? "is-up" : "is-down"}>{summary.closed ? signedUsd(summary.pnlUSD) : "—"}</strong></div>
          <div><span>Profit factor</span><strong>{summary.closed ? (Number.isFinite(summary.profitFactor) ? summary.profitFactor.toFixed(2) : "∞") : "—"}</strong></div>
        </div>
        {journal.status === "unavailable" && <EmptyState>The journal folder is not set up: set ORDERFLOW_JOURNAL_DIR for the server.</EmptyState>}
        {journal.status === "error" && <EmptyState>Could not load the journal: {journal.error}</EmptyState>}
        {journal.status === "loading" && <EmptyState>Loading…</EmptyState>}
        {journal.status === "ready" && !shown.length && (
          <EmptyState>{journal.trades.length ? "No trades in this filter." : "No trades yet: press Long or Short, click the chart, drag the stop and target, then Review & save."}</EmptyState>
        )}
        {journal.status === "ready" && shown.length > 0 && (
          <div className="journal-table-wrap">
            <table className="journal-table">
              <thead>
                <tr>
                  <th>Entry time</th><th>Symbol</th><th>Side</th><th>Entry</th><th>SL</th><th>TP</th><th>R:R</th><th>Status</th><th>R</th><th>PnL</th>
                </tr>
              </thead>
              <tbody>
                {shown.map((t) => {
                  const n = positionNumbers(t.entry, t.stop, t.target, t.riskUSD);
                  const r = tradeResult(t);
                  return (
                    <tr key={t.id} onClick={() => openTrade(t)} tabIndex={0} onKeyDown={(e) => e.key === "Enter" && openTrade(t)}>
                      <td>{when(t.entryTime)}</td>
                      <td>{t.symbol}</td>
                      <td className={`is-${t.side}`}>{t.side === "long" ? "Long" : "Short"}</td>
                      <td>{price(t.entry)}</td>
                      <td>{price(t.stop)}</td>
                      <td>{price(t.target)}</td>
                      <td>{n.rr.toFixed(2)}</td>
                      <td><span className={`journal-status is-${t.status}`}>{STATUS_LABEL[t.status]}</span></td>
                      <td className={r ? (r.r >= 0 ? "is-up" : "is-down") : ""}>{r ? r.r.toFixed(2) : "—"}</td>
                      <td className={r ? (r.pnlUSD >= 0 ? "is-up" : "is-down") : ""}>{r ? signedUsd(r.pnlUSD) : "—"}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </Panel>

      {editing && (
        <TradeEditor
          initial={editing.initial}
          image={editing.image}
          isNew={editing.isNew}
          onCancel={() => setEditing(null)}
          onSave={save}
          onDelete={
            editing.isNew || !editing.initial.id
              ? undefined
              : async () => {
                  await journal.remove(editing.initial.id!);
                  setEditing(null);
                }
          }
        />
      )}
    </div>
  );
}
