"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useCanvas, withAlpha, monoFont, type Palette } from "@/hooks/useCanvas";
import { useSessionStore } from "@/lib/session/SessionContext";
import { niceStep } from "@/lib/chartUtils";
import { formatCompact, priceDecimals } from "@/lib/format";
import { timeframeMs, isTimeframe } from "@/lib/history/candleHistory";
import { positionNumbers, type TradeSide } from "@/lib/journal/types";
import { mergeBars } from "@/lib/klines/merge";
import type { KlineHistory } from "@/hooks/useKlineBars";

// ─── Journal chart window ────────────────────────────────────────
// The terminal's own candles (the symbol, venues and timeframe chosen in
// the top bar), with the venue's REST candles before them (lib/klines), so a
// view the exporter does not record still shows its history. Long / Short,
// then a click places the entry; the stop and target lines are dragged into
// place, or the whole position is moved.

export interface Draft {
  side: TradeSide;
  entryTime: number;
  entry: number;
  stop: number;
  target: number;
}

interface Bar {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
}

type Handle = "entry" | "stop" | "target" | "move";

const AXIS_W = 66;
const TIME_H = 18;
const DEFAULT_BARS = 120;
const RIGHT_PAD = 14; // empty bars on the right, room for the position labels
const HIT_PX = 6;
const TIME_STEPS = [1, 5, 15, 30, 60, 120, 240, 360, 720, 1440, 2880].map((m) => m * 60_000);

const two = (n: number) => String(n).padStart(2, "0");
const hm = (t: number) => {
  const d = new Date(t);
  return `${two(d.getHours())}:${two(d.getMinutes())}`;
};

/** Keep stop < entry < target (long) or target < entry < stop (short), a hair apart. */
function ordered(d: Draft, eps: number): Draft {
  if (d.side === "long") {
    const stop = Math.min(d.stop, d.entry - eps);
    const target = Math.max(d.target, d.entry + eps);
    return { ...d, stop, target };
  }
  const stop = Math.max(d.stop, d.entry + eps);
  const target = Math.min(d.target, d.entry - eps);
  return { ...d, stop, target };
}

export default function JournalChart({
  draft,
  onDraftChange,
  placing,
  onPlaced,
  riskUSD,
  stopPct,
  rr,
  snapshotRef,
  history,
}: {
  draft: Draft | null;
  onDraftChange: (draft: Draft) => void;
  placing: TradeSide | null;
  onPlaced: () => void;
  riskUSD: number;
  stopPct: number;
  rr: number;
  snapshotRef: React.RefObject<(() => string | null) | null>;
  /** The venue's REST candles (hooks/useKlineBars): the history before, and around, the live ones. */
  history: KlineHistory;
}) {
  const candles = useSessionStore((s) => s.candles);
  const current = useSessionStore((s) => s.currentCandle);
  const timeframe = useSessionStore((s) => s.timeframe);
  const tickSize = useSessionStore((s) => s.tickSize);
  const barMs = isTimeframe(timeframe) ? timeframeMs(timeframe) : 60_000;
  const bars = useMemo<Bar[]>(() => {
    const list = candles.map((c) => ({ t: c.openTime, o: c.open, h: c.high, l: c.low, c: c.close }));
    if (current && (!list.length || current.openTime > list[list.length - 1].t)) {
      list.push({ t: current.openTime, o: current.open, h: current.high, l: current.low, c: current.close });
    }
    return mergeBars(history.bars, list, { sameVenue: history.sameVenue, fetchedAt: history.fetchedAt, barMs });
  }, [candles, current, history, barMs]);
  const lastPrice = bars.length ? bars[bars.length - 1].c : NaN;
  const decimals = priceDecimals(tickSize, Number.isFinite(lastPrice) ? lastPrice : undefined);
  const round = useCallback((p: number) => Math.round(p * 10 ** decimals) / 10 ** decimals, [decimals]);

  // The view follows the newest bar until the user pans or zooms (double-click returns).
  const [userView, setUserView] = useState<{ i0: number; i1: number } | null>(null);
  const span = userView ? userView.i1 - userView.i0 : DEFAULT_BARS + RIGHT_PAD;
  const i1 = userView ? userView.i1 : bars.length + RIGHT_PAD;
  const i0 = i1 - span;

  const indexOf = useCallback(
    (t: number) => {
      if (!bars.length) return 0;
      let lo = 0;
      let hi = bars.length - 1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (bars[mid].t === t) return mid;
        if (bars[mid].t < t) lo = mid + 1;
        else hi = mid - 1;
      }
      return (t - bars[0].t) / barMs; // off the loaded candles: by the timeframe
    },
    [bars, barMs]
  );

  const [hover, setHover] = useState<{ x: number; y: number } | null>(null);
  const [cursor, setCursor] = useState("crosshair");
  const layout = useRef<{ plotR: number; plotB: number; lo: number; hi: number } | null>(null);
  const drag = useRef<{ handle: Handle | "pan"; x: number; y: number; draft: Draft | null; view: { i0: number; i1: number }; lo: number; hi: number } | null>(null);
  const [frozen, setFrozen] = useState<{ lo: number; hi: number } | null>(null);

  const draw = useCallback(
    (ctx: CanvasRenderingContext2D, W: number, H: number, p: Palette) => {
      ctx.fillStyle = p.bgPanel;
      ctx.fillRect(0, 0, W, H);
      const plotR = W - AXIS_W;
      const plotB = H - TIME_H;
      if (plotR < 60 || plotB < 60) return;
      if (!bars.length) {
        ctx.font = monoFont(11);
        ctx.fillStyle = p.textMuted;
        ctx.textAlign = "center";
        ctx.fillText("Waiting for candles…", plotR / 2, plotB / 2);
        layout.current = null;
        return;
      }
      // Price range: visible candles and the position, unless a drag froze it.
      let lo = Infinity;
      let hi = -Infinity;
      for (let i = Math.max(0, Math.floor(i0)); i < Math.min(bars.length, Math.ceil(i1)); i++) {
        lo = Math.min(lo, bars[i].l);
        hi = Math.max(hi, bars[i].h);
      }
      if (!Number.isFinite(lo)) lo = hi = lastPrice;
      if (draft) {
        lo = Math.min(lo, draft.stop, draft.target, draft.entry);
        hi = Math.max(hi, draft.stop, draft.target, draft.entry);
      }
      const pad = Math.max((hi - lo) * 0.08, lastPrice * 0.001);
      lo -= pad;
      hi += pad;
      if (frozen) ({ lo, hi } = frozen);
      layout.current = { plotR, plotB, lo, hi };
      const xOf = (i: number) => ((i - i0) / (i1 - i0)) * plotR;
      const yOf = (price: number) => plotB - ((price - lo) / (hi - lo)) * plotB;

      ctx.save();
      ctx.beginPath();
      ctx.rect(0, 0, plotR, plotB);
      ctx.clip();
      const step = niceStep(hi - lo, Math.max(3, Math.floor(plotB / 56)));
      ctx.fillStyle = withAlpha(p.text, 0.05);
      for (let v = Math.ceil(lo / step) * step; v < hi; v += step) ctx.fillRect(0, Math.round(yOf(v)), plotR, 1);

      // Candles.
      const barW = Math.max(1, Math.min((plotR / (i1 - i0)) * 0.7, 14));
      for (let i = Math.max(0, Math.floor(i0) - 1); i < Math.min(bars.length, Math.ceil(i1) + 1); i++) {
        const b = bars[i];
        const x = xOf(i + 0.5);
        ctx.fillStyle = b.c >= b.o ? p.buy : p.sell;
        ctx.fillRect(Math.round(x - 0.5), yOf(b.h), 1, Math.max(1, yOf(b.l) - yOf(b.h)));
        const top = yOf(Math.max(b.o, b.c));
        ctx.fillRect(Math.round(x - barW / 2), top, barW, Math.max(1, yOf(Math.min(b.o, b.c)) - top));
      }

      // Last price.
      ctx.setLineDash([3, 4]);
      ctx.strokeStyle = withAlpha(p.text, 0.45);
      ctx.beginPath();
      ctx.moveTo(0, Math.round(yOf(lastPrice)) + 0.5);
      ctx.lineTo(plotR, Math.round(yOf(lastPrice)) + 0.5);
      ctx.stroke();
      ctx.setLineDash([]);

      // The position: target zone, stop zone, lines, handles and labels.
      const tags: { y: number; text: string; bg: string; fg: string }[] = [];
      if (draft) {
        const left = Math.max(0, xOf(indexOf(draft.entryTime)));
        const yE = yOf(draft.entry);
        const yS = yOf(draft.stop);
        const yT = yOf(draft.target);
        ctx.fillStyle = withAlpha(p.buy, 0.16);
        ctx.fillRect(left, Math.min(yE, yT), plotR - left, Math.abs(yT - yE));
        ctx.fillStyle = withAlpha(p.sell, 0.16);
        ctx.fillRect(left, Math.min(yE, yS), plotR - left, Math.abs(yS - yE));
        const line = (y: number, color: string) => {
          ctx.fillStyle = color;
          ctx.fillRect(left, Math.round(y) - 0.5, plotR - left, 1.5);
          ctx.fillRect(left - 4, y - 4, 8, 8); // handle
        };
        line(yT, p.buy);
        line(yS, p.sell);
        line(yE, p.text);

        const n = positionNumbers(draft.entry, draft.stop, draft.target, riskUSD);
        const fmt = (v: number) => v.toLocaleString("en-US", { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
        const label = (y: number, text: string, color: string, above: boolean) => {
          ctx.font = monoFont(10, 600);
          const w = ctx.measureText(text).width + 12;
          const x = Math.min(plotR - w - 4, left + 8);
          const ty = above ? y - 20 : y + 4;
          ctx.fillStyle = withAlpha(color, 0.92);
          ctx.fillRect(x, ty, w, 16);
          ctx.fillStyle = p.bgPanel;
          ctx.textAlign = "left";
          ctx.textBaseline = "middle";
          ctx.fillText(text, x + 6, ty + 8);
        };
        const targetUp = draft.target > draft.entry;
        label(yT, `Target ${fmt(n.targetDistance)} (${n.targetPct.toFixed(2)}%)  $${formatCompact(n.rewardUSD, 1)}`, p.buy, targetUp);
        label(yS, `Stop ${fmt(n.stopDistance)} (${n.stopPct.toFixed(2)}%)  $${formatCompact(n.riskUSD, 1)}`, p.sell, !targetUp);
        label(yE, `${draft.side === "long" ? "Long" : "Short"}  R:R ${n.rr.toFixed(2)}  Qty ${n.qty.toPrecision(4)}`, p.textSecondary, targetUp ? false : true);
        tags.push({ y: yT, text: fmt(draft.target), bg: p.buy, fg: p.bgPanel }, { y: yS, text: fmt(draft.stop), bg: p.sell, fg: p.bgPanel }, { y: yE, text: fmt(draft.entry), bg: p.textSecondary, fg: p.bgPanel });
      }

      if (hover && hover.x < plotR && hover.y < plotB) {
        ctx.fillStyle = withAlpha(p.text, 0.3);
        ctx.fillRect(Math.round(hover.x), 0, 1, plotB);
        ctx.fillRect(0, Math.round(hover.y), plotR, 1);
      }
      if (placing) {
        ctx.font = monoFont(11, 600);
        ctx.fillStyle = placing === "long" ? p.buy : p.sell;
        ctx.textAlign = "left";
        ctx.textBaseline = "top";
        ctx.fillText(`Click to place the ${placing} entry (Esc cancels)`, 10, 8);
      }
      ctx.restore();

      // Price axis with tags.
      ctx.fillStyle = p.bgPanel;
      ctx.fillRect(plotR, 0, AXIS_W, H);
      ctx.font = monoFont(10);
      ctx.textAlign = "left";
      ctx.textBaseline = "middle";
      ctx.fillStyle = p.textMuted;
      for (let v = Math.ceil(lo / step) * step; v < hi; v += step) {
        const y = yOf(v);
        if (y > 8 && y < plotB - 8) ctx.fillText(v.toLocaleString("en-US", { maximumFractionDigits: decimals }), plotR + 6, y);
      }
      const tag = (y: number, text: string, bg: string, fg: string) => {
        if (y < 0 || y > plotB) return;
        ctx.fillStyle = bg;
        ctx.fillRect(plotR + 1, y - 8, AXIS_W - 2, 16);
        ctx.fillStyle = fg;
        ctx.fillText(text, plotR + 5, y);
      };
      tag(yOf(lastPrice), lastPrice.toLocaleString("en-US", { minimumFractionDigits: decimals, maximumFractionDigits: decimals }), p.text, p.bgPanel);
      for (const t of tags) tag(t.y, t.text, t.bg, t.fg);
      if (hover && hover.x < plotR && hover.y < plotB) {
        const price = lo + ((plotB - hover.y) / plotB) * (hi - lo);
        tag(hover.y, price.toLocaleString("en-US", { minimumFractionDigits: decimals, maximumFractionDigits: decimals }), p.bgActive, p.text);
      }

      // Time axis (local time).
      ctx.fillStyle = p.bgPanel;
      ctx.fillRect(0, plotB, W, TIME_H);
      ctx.fillStyle = p.border;
      ctx.fillRect(0, plotB, plotR, 1);
      const t0 = bars[0].t + i0 * barMs;
      const msPerPx = ((i1 - i0) * barMs) / plotR;
      const tStep = TIME_STEPS.find((s) => s / msPerPx >= 80) ?? TIME_STEPS[TIME_STEPS.length - 1];
      const tz = new Date().getTimezoneOffset() * 60_000;
      ctx.font = monoFont(9);
      ctx.textAlign = "center";
      ctx.fillStyle = p.textMuted;
      for (let t = Math.ceil((t0 - tz) / tStep) * tStep + tz; ; t += tStep) {
        const x = (t - t0) / msPerPx;
        if (x > plotR - 20) break;
        if (x < 20) continue;
        const d = new Date(t);
        ctx.fillText(d.getHours() === 0 && d.getMinutes() === 0 ? `${two(d.getMonth() + 1)}/${two(d.getDate())}` : hm(t), x, plotB + TIME_H / 2 + 1);
      }
    },
    [bars, i0, i1, draft, frozen, hover, placing, riskUSD, decimals, lastPrice, barMs, indexOf]
  );

  const { containerRef, canvasRef } = useCanvas(draw);

  useEffect(() => {
    snapshotRef.current = () => canvasRef.current?.toDataURL("image/png") ?? null;
    return () => {
      snapshotRef.current = null;
    };
  }, [snapshotRef, canvasRef]);

  // Esc leaves placing mode.
  useEffect(() => {
    if (!placing) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onPlaced();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [placing, onPlaced]);

  // Wheel zooms time around the pointer.
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      const l = layout.current;
      if (!l) return;
      e.preventDefault();
      const x = e.clientX - el.getBoundingClientRect().left;
      const f = e.deltaY > 0 ? 1.15 : 1 / 1.15;
      setUserView((v) => {
        const cur = v ?? { i0, i1 };
        const anchor = cur.i0 + (Math.min(x, l.plotR) / l.plotR) * (cur.i1 - cur.i0);
        const next = Math.min(Math.max(20, (cur.i1 - cur.i0) * f), Math.max(60, bars.length + RIGHT_PAD * 2));
        const a0 = anchor - ((anchor - cur.i0) / (cur.i1 - cur.i0)) * next;
        return { i0: a0, i1: a0 + next };
      });
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [containerRef, i0, i1, bars.length]);

  const pos = (e: React.PointerEvent) => {
    const rect = e.currentTarget.getBoundingClientRect();
    return { x: e.clientX - rect.left, y: e.clientY - rect.top };
  };
  const priceAt = (y: number) => {
    const l = layout.current!;
    return l.lo + ((l.plotB - y) / l.plotB) * (l.hi - l.lo);
  };
  const yOfPrice = (price: number) => {
    const l = layout.current!;
    return l.plotB - ((price - l.lo) / (l.hi - l.lo)) * l.plotB;
  };
  const handleAt = (x: number, y: number): Handle | null => {
    const l = layout.current;
    if (!l || !draft || x > l.plotR) return null;
    const left = ((indexOf(draft.entryTime) - i0) / (i1 - i0)) * l.plotR;
    if (x < left - 8) return null;
    for (const h of ["target", "stop", "entry"] as const) if (Math.abs(y - yOfPrice(draft[h])) <= HIT_PX) return h;
    const top = Math.min(yOfPrice(draft.stop), yOfPrice(draft.target));
    const bottom = Math.max(yOfPrice(draft.stop), yOfPrice(draft.target));
    return y > top && y < bottom ? "move" : null;
  };

  const onPointerDown = (e: React.PointerEvent) => {
    const l = layout.current;
    if (!l || e.button !== 0) return;
    const { x, y } = pos(e);
    if (x > l.plotR || y > l.plotB) return;
    if (placing && bars.length) {
      const idx = Math.max(0, Math.min(bars.length - 1, Math.floor(i0 + (x / l.plotR) * (i1 - i0))));
      const entry = round(priceAt(y));
      const dist = entry * (stopPct / 100);
      const stop = round(placing === "long" ? entry - dist : entry + dist);
      const target = round(placing === "long" ? entry + dist * rr : entry - dist * rr);
      onDraftChange({ side: placing, entryTime: bars[idx].t, entry, stop, target });
      onPlaced();
      return;
    }
    e.currentTarget.setPointerCapture?.(e.pointerId);
    const handle = handleAt(x, y);
    drag.current = { handle: handle ?? "pan", x, y, draft, view: { i0, i1 }, lo: l.lo, hi: l.hi };
    if (handle) setFrozen({ lo: l.lo, hi: l.hi });
  };

  const onPointerMove = (e: React.PointerEvent) => {
    const { x, y } = pos(e);
    const l = layout.current;
    const d = drag.current;
    if (d && l) {
      const dPrice = -((y - d.y) / l.plotB) * (d.hi - d.lo);
      const eps = 10 ** -decimals;
      if (d.handle === "pan") {
        const dBars = ((x - d.x) / l.plotR) * (d.view.i1 - d.view.i0);
        if (Math.abs(x - d.x) > 2) setUserView({ i0: d.view.i0 - dBars, i1: d.view.i1 - dBars });
      } else if (d.draft) {
        const base = d.draft;
        if (d.handle === "move") {
          const dBars = Math.round(((x - d.x) / l.plotR) * (i1 - i0));
          const idx = Math.max(0, Math.min(bars.length - 1, Math.round(indexOf(base.entryTime)) + dBars));
          onDraftChange({ ...base, entryTime: bars[idx]?.t ?? base.entryTime, entry: round(base.entry + dPrice), stop: round(base.stop + dPrice), target: round(base.target + dPrice) });
        } else {
          onDraftChange(ordered({ ...base, [d.handle]: round(base[d.handle] + dPrice) }, eps));
        }
      }
      setHover({ x, y });
      return;
    }
    setHover({ x, y });
    const handle = placing ? null : handleAt(x, y);
    setCursor(placing ? "crosshair" : handle === "move" ? "move" : handle ? "ns-resize" : "crosshair");
  };

  const endDrag = () => {
    drag.current = null;
    setFrozen(null);
  };

  return (
    <div
      ref={containerRef}
      className="journal-chart-canvas"
      style={{ cursor }}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
      onPointerLeave={() => setHover(null)}
      onDoubleClick={() => setUserView(null)}
    >
      <canvas ref={canvasRef} />
    </div>
  );
}
