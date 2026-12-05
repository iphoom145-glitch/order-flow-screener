"use client";

import React, { useEffect, useMemo, useState } from "react";
import { formatCompact } from "@/lib/format";
import {
  positionNumbers,
  positionProblem,
  STATUS_LABEL,
  statusFromResult,
  TRADE_STATUSES,
  tradeResult,
  type TradeSide,
  type TradeStatus,
} from "@/lib/journal/types";
import type { TradeInput } from "@/hooks/useJournal";

// ─── Edit window ─────────────────────────────────────────────────
// Every number taken from the chart, editable, with what follows from it
// (size, R:R, result). Nothing is saved until "Confirm & save".

const EMOTIONS = ["Calm", "Confident", "Hesitant", "Fearful", "Greedy", "FOMO", "Revenge", "Tired"];

const two = (n: number) => String(n).padStart(2, "0");
/** ms → value of a datetime-local input, in local time. */
export function toLocalInput(t: number | null): string {
  if (t == null || !Number.isFinite(t)) return "";
  const d = new Date(t);
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}T${two(d.getHours())}:${two(d.getMinutes())}`;
}
export function fromLocalInput(value: string): number | null {
  if (!value) return null;
  const t = new Date(value).getTime();
  return Number.isFinite(t) ? t : null;
}

const num = (v: string) => (v.trim() === "" ? NaN : Number(v));
const usd = (v: number) => (Number.isFinite(v) ? `$${formatCompact(v, 2)}` : "—");

interface Form {
  symbol: string;
  venue: string;
  marketType: string;
  timeframe: string;
  side: TradeSide;
  entryTime: string;
  entry: string;
  stop: string;
  target: string;
  accountUSD: string;
  riskPct: string;
  riskUSD: string;
  feePct: string;
  status: TradeStatus;
  exitPrice: string;
  exitTime: string;
  setup: string;
  tags: string;
  notes: string;
  rating: number | null;
  emotion: string;
}

function toForm(t: TradeInput): Form {
  const s = (v: number | null) => (v == null || !Number.isFinite(v) ? "" : String(v));
  return {
    symbol: t.symbol,
    venue: t.venue,
    marketType: t.marketType,
    timeframe: t.timeframe,
    side: t.side,
    entryTime: toLocalInput(t.entryTime),
    entry: s(t.entry),
    stop: s(t.stop),
    target: s(t.target),
    accountUSD: s(t.accountUSD),
    riskPct: s(t.riskPct),
    riskUSD: s(Math.round(t.riskUSD * 100) / 100),
    feePct: s(t.feePct),
    status: t.status,
    exitPrice: s(t.exitPrice),
    exitTime: toLocalInput(t.exitTime),
    setup: t.setup,
    tags: t.tags.join(", "),
    notes: t.notes,
    rating: t.rating,
    emotion: t.emotion,
  };
}

export default function TradeEditor({
  initial,
  image,
  isNew,
  onCancel,
  onSave,
  onDelete,
}: {
  initial: TradeInput;
  /** Snapshot to show: a data URL for a new trade, or the saved image's URL. */
  image: string | null;
  isNew: boolean;
  onCancel: () => void;
  onSave: (trade: TradeInput) => Promise<void>;
  onDelete?: () => Promise<void>;
}) {
  const [form, setForm] = useState<Form>(() => toForm(initial));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const set = (patch: Partial<Form>) => setForm((f) => ({ ...f, ...patch }));

  // Escape closes without saving.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !busy) onCancel();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [busy, onCancel]);

  const entry = num(form.entry), stop = num(form.stop), target = num(form.target);
  const riskUSD = num(form.riskUSD), feePct = num(form.feePct), exitPrice = num(form.exitPrice);
  const problem = positionProblem(form.side, entry, stop, target);
  const numbers = useMemo(() => (problem ? null : positionNumbers(entry, stop, target, riskUSD)), [problem, entry, stop, target, riskUSD]);
  const result = useMemo(
    () =>
      problem || !(exitPrice > 0)
        ? null
        : tradeResult({ side: form.side, entry, stop, target, riskUSD, feePct: Number.isFinite(feePct) ? feePct : 0, exitPrice }),
    [problem, exitPrice, form.side, entry, stop, target, riskUSD, feePct]
  );

  // Risk % and risk $ follow each other through the account size.
  const onRiskPct = (value: string) => {
    const account = num(form.accountUSD);
    const pct = num(value);
    set({ riskPct: value, ...(account > 0 && pct >= 0 ? { riskUSD: String(Math.round(account * pct) / 100) } : {}) });
  };
  const onRiskUSD = (value: string) => {
    const account = num(form.accountUSD);
    const amount = num(value);
    set({ riskUSD: value, ...(account > 0 && amount >= 0 ? { riskPct: String(Math.round((amount / account) * 1e4) / 100) } : {}) });
  };
  const onAccount = (value: string) => {
    const account = num(value);
    const pct = num(form.riskPct);
    set({ accountUSD: value, ...(account > 0 && pct >= 0 ? { riskUSD: String(Math.round(account * pct) / 100) } : {}) });
  };
  const onExitPrice = (value: string) => {
    const patch: Partial<Form> = { exitPrice: value };
    const price = num(value);
    if (price > 0 && !problem && (form.status === "planned" || form.status === "open")) {
      const r = tradeResult({ side: form.side, entry, stop, target, riskUSD, feePct: Number.isFinite(feePct) ? feePct : 0, exitPrice: price });
      if (r) patch.status = statusFromResult(r);
      if (!form.exitTime) patch.exitTime = toLocalInput(Date.now());
    }
    set(patch);
  };

  const problems: string[] = [];
  if (!form.symbol.trim()) problems.push("Symbol is empty");
  if (problem) problems.push(problem);
  if (!(riskUSD > 0)) problems.push("Risk $ must be above 0");
  if (!(num(form.accountUSD) >= 0)) problems.push("Account $ must be 0 or more");
  if (!(feePct >= 0 && feePct <= 1)) problems.push("Fee % per side must be between 0 and 1");
  if (fromLocalInput(form.entryTime) == null) problems.push("Entry time is empty");
  if (form.exitPrice.trim() && !(exitPrice > 0)) problems.push("Exit price must be above 0");

  const confirm = async () => {
    if (problems.length) return;
    setBusy(true);
    setError(null);
    try {
      await onSave({
        ...(initial.id ? { id: initial.id } : {}),
        symbol: form.symbol.trim(),
        venue: form.venue,
        marketType: form.marketType,
        timeframe: form.timeframe,
        side: form.side,
        entryTime: fromLocalInput(form.entryTime)!,
        entry,
        stop,
        target,
        accountUSD: num(form.accountUSD) || 0,
        riskPct: num(form.riskPct) || 0,
        riskUSD,
        feePct,
        status: form.status,
        exitPrice: exitPrice > 0 ? exitPrice : null,
        exitTime: exitPrice > 0 ? fromLocalInput(form.exitTime) : null,
        setup: form.setup,
        tags: form.tags.split(",").map((t) => t.trim()).filter(Boolean),
        notes: form.notes,
        rating: form.rating,
        emotion: form.emotion,
      });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  };

  const field = (label: string, input: React.ReactNode, hint?: string) => (
    <label className="trade-field" title={hint}>
      <span>{label}</span>
      {input}
    </label>
  );

  return (
    <div className="trade-editor-backdrop" role="presentation" onMouseDown={(e) => e.target === e.currentTarget && !busy && onCancel()}>
      <section className="trade-editor" role="dialog" aria-modal="true" aria-labelledby="trade-editor-title">
        <header className="trade-editor-head">
          <h2 id="trade-editor-title">{isNew ? "Review the trade" : "Edit the trade"}</h2>
          <span className={`trade-side is-${form.side}`}>{form.side === "long" ? "Long" : "Short"}</span>
          <button type="button" className="trade-editor-close" onClick={onCancel} disabled={busy} aria-label="Close">×</button>
        </header>

        <div className="trade-editor-body">
          <div className="trade-editor-main">
            <fieldset>
              <legend>Market</legend>
              <div className="trade-grid">
                {field("Symbol", <input value={form.symbol} onChange={(e) => set({ symbol: e.target.value })} />)}
                {field("Side", (
                  <select value={form.side} onChange={(e) => set({ side: e.target.value as TradeSide })}>
                    <option value="long">Long</option>
                    <option value="short">Short</option>
                  </select>
                ))}
                {field("Source", <input value={form.venue} onChange={(e) => set({ venue: e.target.value })} />)}
                {field("Timeframe", <input value={form.timeframe} onChange={(e) => set({ timeframe: e.target.value })} />)}
                {field("Entry time", <input type="datetime-local" value={form.entryTime} onChange={(e) => set({ entryTime: e.target.value })} />)}
              </div>
            </fieldset>

            <fieldset>
              <legend>Prices (from the chart)</legend>
              <div className="trade-grid is-three">
                {field("Entry", <input inputMode="decimal" value={form.entry} onChange={(e) => set({ entry: e.target.value })} />)}
                {field("Stop loss", <input inputMode="decimal" className="is-stop" value={form.stop} onChange={(e) => set({ stop: e.target.value })} />)}
                {field("Take profit", <input inputMode="decimal" className="is-target" value={form.target} onChange={(e) => set({ target: e.target.value })} />)}
              </div>
            </fieldset>

            <fieldset>
              <legend>Size</legend>
              <div className="trade-grid">
                {field("Account $", <input inputMode="decimal" value={form.accountUSD} onChange={(e) => onAccount(e.target.value)} />)}
                {field("Risk %", <input inputMode="decimal" value={form.riskPct} onChange={(e) => onRiskPct(e.target.value)} />)}
                {field("Risk $", <input inputMode="decimal" value={form.riskUSD} onChange={(e) => onRiskUSD(e.target.value)} />, "Money lost at the stop, before fees")}
                {field("Fee % per side", <input inputMode="decimal" value={form.feePct} onChange={(e) => set({ feePct: e.target.value })} />)}
              </div>
            </fieldset>

            <dl className="trade-numbers">
              <dt>Stop distance</dt>
              <dd>{numbers ? `${numbers.stopDistance.toPrecision(6)} (${numbers.stopPct.toFixed(3)}%)` : "—"}</dd>
              <dt>Target distance</dt>
              <dd>{numbers ? `${numbers.targetDistance.toPrecision(6)} (${numbers.targetPct.toFixed(3)}%)` : "—"}</dd>
              <dt>Risk / reward</dt>
              <dd>{numbers ? numbers.rr.toFixed(2) : "—"}</dd>
              <dt>Qty (risk ÷ stop distance)</dt>
              <dd>{numbers ? numbers.qty.toPrecision(5) : "—"}</dd>
              <dt>Notional</dt>
              <dd>{numbers ? usd(numbers.notionalUSD) : "—"}</dd>
              <dt>At target / at stop</dt>
              <dd>{numbers ? `+${usd(numbers.rewardUSD)} / −${usd(numbers.riskUSD)}` : "—"}</dd>
            </dl>

            <fieldset>
              <legend>Result</legend>
              <div className="trade-grid is-three">
                {field("Status", (
                  <select value={form.status} onChange={(e) => set({ status: e.target.value as TradeStatus })}>
                    {TRADE_STATUSES.map((s) => <option key={s} value={s}>{STATUS_LABEL[s]}</option>)}
                  </select>
                ))}
                {field("Exit price", <input inputMode="decimal" value={form.exitPrice} onChange={(e) => onExitPrice(e.target.value)} />)}
                {field("Exit time", <input type="datetime-local" value={form.exitTime} onChange={(e) => set({ exitTime: e.target.value })} />)}
              </div>
              {result && (
                <div className={`trade-result ${result.pnlUSD >= 0 ? "is-up" : "is-down"}`}>
                  {result.r >= 0 ? "+" : ""}{result.r.toFixed(2)} R · {result.pnlUSD >= 0 ? "+" : "−"}{usd(Math.abs(result.pnlUSD))} after {usd(result.feesUSD)} fees
                </div>
              )}
            </fieldset>

            <fieldset>
              <legend>Notes</legend>
              <div className="trade-grid">
                {field("Setup", <input value={form.setup} placeholder="e.g. OB retest" onChange={(e) => set({ setup: e.target.value })} />)}
                {field("Tags", <input value={form.tags} placeholder="comma separated: OB, Expansion" onChange={(e) => set({ tags: e.target.value })} />)}
                {field("Emotion", (
                  <>
                    <input list="trade-emotions" value={form.emotion} onChange={(e) => set({ emotion: e.target.value })} />
                    <datalist id="trade-emotions">{EMOTIONS.map((e) => <option key={e} value={e} />)}</datalist>
                  </>
                ))}
                {field("Rating", (
                  <span className="trade-rating" role="radiogroup" aria-label="Rating">
                    {[1, 2, 3, 4, 5].map((n) => (
                      <button key={n} type="button" role="radio" aria-checked={form.rating === n} className={form.rating !== null && n <= form.rating ? "is-on" : ""} onClick={() => set({ rating: form.rating === n ? null : n })}>★</button>
                    ))}
                  </span>
                ))}
              </div>
              <textarea value={form.notes} rows={3} placeholder="Why this trade, what you saw, what you would do differently" onChange={(e) => set({ notes: e.target.value })} />
            </fieldset>
          </div>

          <aside className="trade-editor-side">
            {image ? (
              // eslint-disable-next-line @next/next/no-img-element -- a data URL or the local journal API, nothing to optimise
              <img src={image} alt="Chart when the trade was planned" />
            ) : (
              <div className="trade-no-image">No chart snapshot</div>
            )}
          </aside>
        </div>

        <footer className="trade-editor-foot">
          <div className="trade-problems">
            {[...problems, ...(error ? [error] : [])].map((p) => <div key={p}>{p}</div>)}
          </div>
          {onDelete && !isNew && (
            confirmDelete ? (
              <button type="button" className="ui-button trade-delete" disabled={busy} onClick={async () => { setBusy(true); try { await onDelete(); } catch (e) { setError(e instanceof Error ? e.message : String(e)); setBusy(false); } }}>
                Delete for good
              </button>
            ) : (
              <button type="button" className="ui-button" disabled={busy} onClick={() => setConfirmDelete(true)}>Delete…</button>
            )
          )}
          <button type="button" className="ui-button" onClick={onCancel} disabled={busy}>Cancel</button>
          <button type="button" className="ui-button trade-confirm" onClick={confirm} disabled={busy || problems.length > 0}>
            {busy ? "Saving…" : "Confirm & save"}
          </button>
        </footer>
      </section>
    </div>
  );
}
