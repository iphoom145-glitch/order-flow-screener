"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useCanvas, withAlpha, monoFont, type Palette } from "@/hooks/useCanvas";
import { useLiqMapData } from "@/hooks/useLiqMapData";
import { binSizeFor, buildLiqMap, columnMsFor, DEFAULT_TIERS, type LiqMapGrid } from "@/lib/liqmap/model";
import { LIQ_VENUES, LIQ_VENUE_LABEL, type LiqEvent, type LiqMinute, type LiqVenue } from "@/lib/liqmap/types";
import { rampGradient, rampTable } from "@/lib/liqmap/colors";
import { LIQ_LEVERAGES, LIQ_OI_STEPS, LIQ_RAMPS, LIQ_RANGES, useLiqMapSettings } from "@/lib/liqmap/settingsStore";
import { niceStep } from "@/lib/chartUtils";
import { formatCompact } from "@/lib/format";
import { Icon } from "@/components/ui/Icons";
import { Button, EmptyState, Menu, MenuCheckbox, MenuSection, Panel, Segmented } from "@/components/ui/Primitives";

// ─── Liquidation map ─────────────────────────────────────────────
// Estimated liquidation levels as a heatmap (time × price): where leveraged
// positions opened over the last days would be force-closed, built from the
// exporter's archive (lib/liqmap). Brighter = more USD waiting at that
// price; a band ends when the price trades through it. Candles and the
// liquidations the feeds reported are drawn on top.

const SYMBOL = "BTCUSDT";
/** Venues that publish their liquidations; the others only add open interest. */
const LIQ_FEEDS: ReadonlySet<LiqVenue> = new Set<LiqVenue>(["binance", "bybit", "okx", "kraken", "gate"]);
const AXIS_W = 64;
const TIME_H = 18;
/** Price kept in the grid beyond the range's high and low (10× levels sit 9.5% away). */
const GRID_MARGIN = 0.12;
const TIME_STEPS = [5, 10, 15, 30, 60, 120, 180, 240, 360, 720, 1440, 2880].map((m) => m * 60_000);

const two = (n: number) => String(n).padStart(2, "0");
const hm = (t: number) => {
  const d = new Date(t);
  return `${two(d.getHours())}:${two(d.getMinutes())}`;
};
const mdhm = (t: number) => {
  const d = new Date(t);
  return `${two(d.getMonth() + 1)}/${two(d.getDate())} ${hm(t)}`;
};
const usd = (v: number) => (v > 0 ? `$${formatCompact(v, 1)}` : "—");
const priceText = (v: number) => (Number.isFinite(v) ? Math.round(v).toLocaleString("en-US") : "—");
const pctText = (v: number) => `${v >= 0 ? "+" : ""}${(v * 100).toFixed(2)}%`;

interface View {
  c0: number;
  c1: number;
  p0: number;
  p1: number;
}

interface MapModel {
  grid: LiqMapGrid;
  home: View;
  firstT: number;
}

function computeMap(
  minutes: readonly LiqMinute[],
  events: readonly LiqEvent[],
  venues: readonly LiqVenue[],
  leverages: readonly number[],
  oiStepMinutes: number,
  rangeMs: number
): MapModel | null {
  if (!minutes.length) return null;
  const last = minutes[minutes.length - 1];
  const columnMs = columnMsFor(rangeMs);
  const cols = Math.round(rangeMs / columnMs);
  const end = Math.ceil((last.t + 60_000) / columnMs) * columnMs;
  const from = end - cols * columnMs;
  let lo = Infinity;
  let hi = -Infinity;
  for (const m of minutes) {
    if (m.t < from) continue;
    if (m.l < lo) lo = m.l;
    if (m.h > hi) hi = m.h;
  }
  if (!Number.isFinite(lo)) lo = hi = last.c;
  const tiers = DEFAULT_TIERS.filter((t) => leverages.includes(t.leverage));
  const grid = buildLiqMap(
    minutes,
    { venues, binSize: binSizeFor(last.c), tiers: tiers.length ? tiers : DEFAULT_TIERS, events, oiStepMinutes },
    { from, columnMs, cols, priceLo: lo * (1 - GRID_MARGIN), priceHi: hi * (1 + GRID_MARGIN) }
  );
  const pad = Math.max((hi - lo) * 0.9, last.c * 0.03);
  return { grid, home: { c0: 0, c1: cols, p0: lo - pad, p1: hi + pad }, firstT: minutes[0].t };
}

interface KeyLevel {
  price: number;
  usd: number;
  pct: number;
}

function summarize(grid: LiqMapGrid) {
  const price = grid.lastPrice;
  const keyBins = Math.max(1, Math.round((price * 0.002) / grid.binSize));
  const step = keyBins * grid.binSize;
  const levels = (side: Map<number, number>, above: boolean): KeyLevel[] => {
    const buckets = new Map<number, number>();
    for (const [bin, value] of side) {
      const at = (bin + 0.5) * grid.binSize;
      if (above ? at < price : at > price) continue;
      if (Math.abs(at - price) / price > GRID_MARGIN) continue;
      const key = Math.floor(bin / keyBins);
      buckets.set(key, (buckets.get(key) ?? 0) + value);
    }
    return [...buckets]
      .map(([key, value]) => ({ price: (key + 0.5) * step, usd: value, pct: ((key + 0.5) * step - price) / price }))
      .sort((a, b) => b.usd - a.usd)
      .slice(0, 8)
      .sort((a, b) => b.price - a.price);
  };
  const sum = (values: Iterable<number>) => {
    let s = 0;
    for (const v of values) s += v;
    return s;
  };
  const upTo = (arr: Float64Array) => sum(arr.subarray(0, grid.lastCol + 1));
  const shorts = levels(grid.openShort, true);
  const longs = levels(grid.openLong, false);
  return {
    step,
    shorts,
    longs,
    openLong: sum(grid.openLong.values()),
    openShort: sum(grid.openShort.values()),
    reportedLong: upTo(grid.realizedLong),
    reportedShort: upTo(grid.realizedShort),
    sweptLong: upTo(grid.sweptLong),
    sweptShort: upTo(grid.sweptShort),
    largest: Math.max(0, ...shorts.map((l) => l.usd), ...longs.map((l) => l.usd)),
  };
}

/** What the last frame drew, for pointer handling and the tooltip. */
interface Layout {
  plotR: number;
  plotB: number;
  view: View;
  /** Bins per drawn row, first drawn row (in rows of k bins), first column, and the summed cells. */
  k: number;
  rLo: number;
  m: number;
  cStart: number;
  n: number;
  values: Float32Array;
  top: number;
}

interface Tip {
  x: number;
  y: number;
  time: number;
  close: number | null;
  change: number | null;
  minutesBefore: number;
  columnMin: number;
  step: number;
  heads: string[];
  rows: { price: number; current: boolean; cells: (number | null)[] }[];
  top: number;
  level: number;
  longs: number;
  shorts: number;
  fromPrice: number;
  openToHere: number;
}

function tipAt(x: number, y: number, layout: Layout, grid: LiqMapGrid): Tip | null {
  const { view: w, k, rLo, m, cStart, n, values, top, plotR, plotB } = layout;
  if (x >= plotR || y >= plotB) return null;
  const col = Math.floor(w.c0 + (x / plotR) * (w.c1 - w.c0));
  const price = w.p0 + ((plotB - y) / plotB) * (w.p1 - w.p0);
  const rj = Math.floor(price / grid.binSize / k) - rLo;
  const ci = col - cStart;
  if (col < 0 || col > grid.lastCol || rj < 0 || rj >= m) return null;
  const rowPrice = (r: number) => (rLo + r + 0.5) * k * grid.binSize;
  const cell = (c: number, r: number) => (c >= 0 && c < n && r >= 0 && r < m ? values[c * m + r] : null);
  const candle = grid.candles[col];
  const prev = grid.candles[col - 1];
  const prevClose = prev && !Number.isNaN(prev.c) ? prev.c : candle.o;
  let longs = 0;
  const b0 = (rLo + rj) * k - grid.binLo;
  for (let row = Math.max(0, b0); row < Math.min(grid.rows, b0 + k); row++) longs += grid.long[col * grid.rows + row];
  const level = cell(ci, rj) ?? 0;
  const last = grid.lastPrice;
  const target = rowPrice(rj);
  let openToHere = 0;
  if (target < last) {
    for (const [bin, value] of grid.openLong) {
      const at = (bin + 0.5) * grid.binSize;
      if (at >= target && at <= last) openToHere += value;
    }
  } else {
    for (const [bin, value] of grid.openShort) {
      const at = (bin + 0.5) * grid.binSize;
      if (at <= target && at >= last) openToHere += value;
    }
  }
  const dcs = [-2, -1, 0, 1, 2];
  return {
    x,
    y,
    time: grid.t0 + col * grid.columnMs,
    close: Number.isNaN(candle.c) ? null : candle.c,
    change: Number.isNaN(candle.c) ? null : candle.c / prevClose - 1,
    minutesBefore: Math.round((grid.lastT - (grid.t0 + col * grid.columnMs)) / 60_000),
    columnMin: grid.columnMs / 60_000,
    step: k * grid.binSize,
    heads: dcs.map((dc) => (col + dc >= 0 && col + dc <= grid.lastCol ? hm(grid.t0 + (col + dc) * grid.columnMs) : "")),
    rows: [3, 2, 1, 0, -1, -2, -3].map((dr) => ({ price: rowPrice(rj + dr), current: dr === 0, cells: dcs.map((dc) => cell(ci + dc, rj + dr)) })),
    top,
    level,
    longs,
    shorts: Math.max(0, level - longs),
    fromPrice: target / last - 1,
    openToHere,
  };
}

export default function LiquidationMap() {
  const { data, refresh } = useLiqMapData(SYMBOL);
  const settings = useLiqMapSettings();
  const update = settings.update;
  useEffect(() => {
    void useLiqMapSettings.persist.rehydrate();
  }, []);

  const range = LIQ_RANGES.find((r) => r.value === settings.range) ?? LIQ_RANGES[1];
  const model = useMemo(
    () => computeMap(data.minutes, data.events, settings.venues, settings.leverages, settings.oiStep, range.ms),
    [data.minutes, data.events, settings.venues, settings.leverages, settings.oiStep, range.ms]
  );
  const summary = useMemo(() => (model ? summarize(model.grid) : null), [model]);

  // The view follows the data until the user pans or zooms; double-click returns to it.
  const [userView, setUserView] = useState<View | null>(null);
  const view = userView ?? model?.home ?? null;
  const [tip, setTip] = useState<Tip | null>(null);
  const layoutRef = useRef<Layout | null>(null);
  const offscreen = useRef<HTMLCanvasElement | null>(null);

  const draw = useCallback(
    (ctx: CanvasRenderingContext2D, W: number, H: number, p: Palette) => {
      ctx.fillStyle = p.bgPanel;
      ctx.fillRect(0, 0, W, H);
      layoutRef.current = null;
      if (!model || !view) return;
      const { grid } = model;
      const plotR = W - AXIS_W;
      const plotB = H - TIME_H;
      if (plotR < 40 || plotB < 40) return;
      const { c0, c1, p0, p1 } = view;
      const xOf = (c: number) => ((c - c0) / (c1 - c0)) * plotR;
      const yOf = (price: number) => plotB - ((price - p0) / (p1 - p0)) * plotB;
      const lut = rampTable(settings.ramp);

      ctx.save();
      ctx.beginPath();
      ctx.rect(0, 0, plotR, plotB);
      ctx.clip();
      // Plot background: the ramp's empty colour, like an empty cell.
      if (lut[3] > 0) {
        ctx.fillStyle = `rgba(${lut[0]}, ${lut[1]}, ${lut[2]}, ${lut[3] / 255})`;
        ctx.fillRect(0, 0, plotR, plotB);
      }

      // Heatmap: visible columns × rows of k bins, long + short summed.
      const cStart = Math.max(0, Math.floor(c0));
      const cEnd = Math.min(grid.lastCol + 1, Math.ceil(c1));
      const k = Math.max(1, Math.ceil((p1 - p0) / grid.binSize / (plotB / 2)));
      const rLo = Math.floor(Math.max(grid.binLo, Math.floor(p0 / grid.binSize)) / k);
      const rHi = Math.ceil(Math.min(grid.binLo + grid.rows, Math.ceil(p1 / grid.binSize)) / k);
      const n = Math.max(0, cEnd - cStart);
      const m = Math.max(0, rHi - rLo);
      const values = new Float32Array(n * m);
      let max = 0;
      for (let ci = 0; ci < n; ci++) {
        const base = (cStart + ci) * grid.rows;
        for (let rj = 0; rj < m; rj++) {
          let sum = 0;
          const b0 = (rLo + rj) * k - grid.binLo;
          for (let row = Math.max(0, b0); row < Math.min(grid.rows, b0 + k); row++) sum += grid.long[base + row] + grid.short[base + row];
          values[ci * m + rj] = sum;
          if (sum > max) max = sum;
        }
      }
      const top = max * settings.intensity;
      if (n > 0 && m > 0 && top > 0) {
        const image = new ImageData(n, m);
        for (let ci = 0; ci < n; ci++) {
          for (let rj = 0; rj < m; rj++) {
            const v = values[ci * m + rj];
            const idx = v > 0 ? Math.max(1, Math.min(255, Math.round(Math.pow(Math.min(1, v / top), 0.75) * 255))) : 0;
            if (idx === 0 && lut[3] === 0) continue;
            const px = ((m - 1 - rj) * n + ci) * 4;
            image.data[px] = lut[idx * 4];
            image.data[px + 1] = lut[idx * 4 + 1];
            image.data[px + 2] = lut[idx * 4 + 2];
            image.data[px + 3] = lut[idx * 4 + 3];
          }
        }
        const off = (offscreen.current ??= document.createElement("canvas"));
        off.width = n;
        off.height = m;
        off.getContext("2d")!.putImageData(image, 0, 0);
        ctx.imageSmoothingEnabled = false;
        const yTop = yOf(rHi * k * grid.binSize);
        const yBottom = yOf(rLo * k * grid.binSize);
        ctx.drawImage(off, 0, 0, n, m, xOf(cStart), yTop, xOf(cEnd) - xOf(cStart), yBottom - yTop);
      }

      // Faint price guides.
      const priceStep = niceStep(p1 - p0, Math.max(3, Math.floor(plotB / 60)));
      ctx.fillStyle = withAlpha(p.text, 0.05);
      for (let v = Math.ceil(p0 / priceStep) * priceStep; v < p1; v += priceStep) ctx.fillRect(0, Math.round(yOf(v)), plotR, 1);

      // Candles.
      const colW = xOf(1) - xOf(0);
      const bodyW = Math.max(1, Math.min(colW * 0.6, 9));
      for (let c = cStart; c < cEnd; c++) {
        const candle = grid.candles[c];
        if (Number.isNaN(candle.o)) continue;
        const x = xOf(c + 0.5);
        ctx.fillStyle = candle.c >= candle.o ? p.buy : p.sell;
        ctx.fillRect(Math.round(x - 0.5), yOf(candle.h), 1, Math.max(1, yOf(candle.l) - yOf(candle.h)));
        const yBody = yOf(Math.max(candle.o, candle.c));
        ctx.fillRect(Math.round(x - bodyW / 2), yBody, bodyW, Math.max(1, yOf(Math.min(candle.o, candle.c)) - yBody));
      }

      // Liquidations the feeds reported, one by one (archived since the exporter keeps them).
      const t0 = grid.t0 + c0 * grid.columnMs;
      const msPerPx = ((c1 - c0) * grid.columnMs) / plotR;
      if (settings.reported && grid.events.length) {
        let biggest = 0;
        for (const e of grid.events) biggest = Math.max(biggest, e.usd);
        for (const e of grid.events) {
          const x = (e.t - t0) / msPerPx;
          if (x < 0 || x > plotR) continue;
          ctx.beginPath();
          ctx.arc(x, yOf(e.price), 1.5 + 7 * Math.sqrt(e.usd / biggest), 0, Math.PI * 2);
          ctx.fillStyle = withAlpha(e.side === "long" ? p.sell : p.buy, 0.55);
          ctx.fill();
        }
      }

      // Last price.
      const last = grid.lastPrice;
      const yLast = yOf(last);
      ctx.setLineDash([4, 4]);
      ctx.strokeStyle = withAlpha(p.text, 0.55);
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(0, Math.round(yLast) + 0.5);
      ctx.lineTo(plotR, Math.round(yLast) + 0.5);
      ctx.stroke();
      ctx.setLineDash([]);

      // Crosshair.
      if (tip) {
        ctx.fillStyle = withAlpha(p.text, 0.35);
        ctx.fillRect(Math.round(tip.x), 0, 1, plotB);
        ctx.fillRect(0, Math.round(tip.y), plotR, 1);
      }
      ctx.restore();

      // Price axis.
      ctx.fillStyle = p.bgPanel;
      ctx.fillRect(plotR, 0, AXIS_W, H);
      ctx.font = monoFont(10);
      ctx.textAlign = "left";
      ctx.textBaseline = "middle";
      ctx.fillStyle = p.textMuted;
      for (let v = Math.ceil(p0 / priceStep) * priceStep; v < p1; v += priceStep) {
        const y = yOf(v);
        if (y < 8 || y > plotB - 8) continue;
        ctx.fillText(priceText(v), plotR + 6, y);
      }
      const tag = (y: number, text: string, bg: string, fg: string) => {
        ctx.fillStyle = bg;
        ctx.fillRect(plotR + 1, y - 8, AXIS_W - 2, 16);
        ctx.fillStyle = fg;
        ctx.fillText(text, plotR + 6, y);
      };
      if (yLast >= 0 && yLast <= plotB) tag(yLast, priceText(last), p.text, p.bgPanel);
      if (tip) tag(tip.y, priceText(p0 + ((plotB - tip.y) / plotB) * (p1 - p0)), p.bgActive, p.text);

      // Time axis, on local time.
      ctx.fillStyle = p.bgPanel;
      ctx.fillRect(0, plotB, W, TIME_H);
      ctx.fillStyle = p.border;
      ctx.fillRect(0, plotB, plotR, 1);
      const step = TIME_STEPS.find((s) => s / msPerPx >= 90) ?? TIME_STEPS[TIME_STEPS.length - 1];
      const tz = new Date().getTimezoneOffset() * 60_000;
      ctx.font = monoFont(9);
      ctx.textAlign = "center";
      ctx.fillStyle = p.textMuted;
      for (let t = Math.ceil((t0 - tz) / step) * step + tz; ; t += step) {
        const x = (t - t0) / msPerPx;
        if (x > plotR - 20) break;
        if (x < 20) continue;
        const d = new Date(t);
        ctx.fillText(d.getHours() === 0 && d.getMinutes() === 0 ? `${two(d.getMonth() + 1)}/${two(d.getDate())}` : hm(t), x, plotB + TIME_H / 2 + 1);
      }

      layoutRef.current = { plotR, plotB, view, k, rLo, m, cStart, n, values, top };
    },
    [model, view, settings.ramp, settings.intensity, settings.reported, tip]
  );

  const { containerRef, canvasRef } = useCanvas(draw);

  // Wheel: zoom time around the pointer; over the price axis or with Shift, zoom price.
  useEffect(() => {
    const el = containerRef.current;
    if (!el || !model) return;
    const onWheel = (e: WheelEvent) => {
      const layout = layoutRef.current;
      if (!layout) return;
      e.preventDefault();
      const rect = el.getBoundingClientRect();
      const x = e.clientX - rect.left;
      const y = e.clientY - rect.top;
      const f = e.deltaY > 0 ? 1.15 : 1 / 1.15;
      setTip(null);
      setUserView((current) => {
        const w = current ?? layout.view;
        if (e.shiftKey || x > layout.plotR) {
          const anchor = w.p0 + ((layout.plotB - y) / layout.plotB) * (w.p1 - w.p0);
          const last = model.grid.lastPrice;
          const span = Math.min(last * 0.6, Math.max(last * 0.004, (w.p1 - w.p0) * f));
          const p0 = anchor - ((anchor - w.p0) / (w.p1 - w.p0)) * span;
          return { ...w, p0, p1: p0 + span };
        }
        const anchor = w.c0 + (x / layout.plotR) * (w.c1 - w.c0);
        const span = Math.min(model.grid.cols * 1.25, Math.max(12, (w.c1 - w.c0) * f));
        const c0 = anchor - ((anchor - w.c0) / (w.c1 - w.c0)) * span;
        return { ...w, c0, c1: c0 + span };
      });
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [containerRef, model]);

  const drag = useRef<{ x: number; y: number; view: View; moved: boolean } | null>(null);
  const pointerPos = (e: React.PointerEvent) => {
    const rect = e.currentTarget.getBoundingClientRect();
    return { x: e.clientX - rect.left, y: e.clientY - rect.top };
  };
  const onPointerDown = (e: React.PointerEvent) => {
    if (!view || e.button !== 0) return;
    e.currentTarget.setPointerCapture?.(e.pointerId);
    drag.current = { ...pointerPos(e), view, moved: false };
  };
  const onPointerMove = (e: React.PointerEvent) => {
    const { x, y } = pointerPos(e);
    const layout = layoutRef.current;
    const start = drag.current;
    if (start && layout) {
      if (!start.moved && Math.abs(x - start.x) + Math.abs(y - start.y) < 3) return;
      start.moved = true;
      const dc = ((x - start.x) / layout.plotR) * (start.view.c1 - start.view.c0);
      const dp = ((y - start.y) / layout.plotB) * (start.view.p1 - start.view.p0);
      setUserView({ c0: start.view.c0 - dc, c1: start.view.c1 - dc, p0: start.view.p0 + dp, p1: start.view.p1 + dp });
      setTip(null);
      return;
    }
    setTip(layout && model ? tipAt(x, y, layout, model.grid) : null);
  };
  const onPointerUp = () => {
    drag.current = null;
  };

  const screenshot = () => {
    canvasRef.current?.toBlob((blob) => {
      if (!blob) return;
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `liquidation-map-${SYMBOL}-${new Date().toISOString().slice(0, 16).replace(/[-:T]/g, "")}.png`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1_000);
    });
  };

  // Venue shares of open interest, from the latest minute that has them.
  const shares = useMemo(() => {
    for (let i = data.minutes.length - 1; i >= 0; i--) {
      const share = data.minutes[i].oiShare;
      if (share) return share;
    }
    return null;
  }, [data.minutes]);
  const allVenues = settings.venues.length === LIQ_VENUES.length;
  const sourceLabel = allVenues ? "All perps" : settings.venues.length === 1 ? LIQ_VENUE_LABEL[settings.venues[0]] : `${settings.venues.length} venues`;
  const toggleVenue = (venue: LiqVenue, on: boolean) => {
    // From All perps, picking a venue shows that venue alone; after that, venues add and drop.
    if (allVenues) return update({ venues: [venue] });
    const next = on ? [...settings.venues, venue] : settings.venues.filter((v) => v !== venue);
    if (next.length) update({ venues: next });
  };
  const toggleLeverage = (leverage: number, on: boolean) => {
    const next = on ? [...settings.leverages, leverage] : settings.leverages.filter((l) => l !== leverage);
    if (next.length) update({ leverages: next });
  };
  const feeds = settings.venues.filter((v) => LIQ_FEEDS.has(v));
  const lastT = data.minutes.at(-1)?.t;

  const actions = (
    <div className="liqmap-actions">
      <Segmented
        value={settings.range}
        onChange={(value) => {
          setUserView(null);
          update({ range: value });
        }}
        options={LIQ_RANGES.map((r) => ({ value: r.value, label: r.label }))}
        ariaLabel="Range"
      />
      <Menu label={<span className="liqmap-menu-label"><Icon.Layers /> {sourceLabel}</span>} hint="Sources: whose open interest builds the map">
        <MenuSection title="Sources">
          <MenuCheckbox checked={allVenues} onChange={() => update({ venues: [...LIQ_VENUES] })} label="All perps" hint="All ten perpetual venues" />
          {LIQ_VENUES.map((venue, i) => (
            <MenuCheckbox
              key={venue}
              checked={settings.venues.includes(venue)}
              onChange={(on) => toggleVenue(venue, on)}
              label={`${LIQ_VENUE_LABEL[venue]}${shares ? ` · ${(shares[i] * 100).toFixed(1)}% OI` : ""}`}
              hint={LIQ_FEEDS.has(venue) ? "Open interest and reported liquidations" : "Open interest only: no public liquidation feed"}
            />
          ))}
        </MenuSection>
      </Menu>
      <Menu label={<span className="liqmap-menu-label"><Icon.Sliders /> Display</span>} hint="Leverage tiers and overlays">
        <MenuSection title="Leverage tiers">
          {LIQ_LEVERAGES.map((leverage) => (
            <MenuCheckbox key={leverage} checked={settings.leverages.includes(leverage)} onChange={(on) => toggleLeverage(leverage, on)} label={`${leverage}×`} />
          ))}
        </MenuSection>
        <MenuSection title="Open-interest step">
          {LIQ_OI_STEPS.map((step) => (
            <MenuCheckbox
              key={step}
              checked={settings.oiStep === step}
              onChange={() => update({ oiStep: step })}
              label={`${step} min`}
              hint="Open interest is compared over this many minutes; shorter counts positions that are opened and closed again soon"
            />
          ))}
        </MenuSection>
        <MenuSection title="Overlays">
          <MenuCheckbox
            checked={settings.reported}
            onChange={(reported) => update({ reported })}
            label="Reported liquidations"
            hint="A dot for each liquidation the feeds reported (archived one by one since the exporter keeps them)"
          />
        </MenuSection>
      </Menu>
      <Segmented value={settings.ramp} onChange={(ramp) => update({ ramp })} options={LIQ_RAMPS} ariaLabel="Colours" />
      <label className="liqmap-intensity" data-hint="Top of the colour scale: lower makes smaller levels brighter">
        <span className="liqmap-intensity-bar" style={{ background: rampGradient(settings.ramp) }} />
        <input
          type="range"
          min={5}
          max={100}
          value={Math.round(settings.intensity * 100)}
          onChange={(e) => update({ intensity: Number(e.target.value) / 100 })}
          aria-label="Intensity"
        />
        <span className="liqmap-intensity-value">{Math.round(settings.intensity * 100)}%</span>
      </label>
      <Button className="liqmap-updated" onClick={refresh} data-hint="Refresh now">
        <Icon.Restart /> {lastT ? `Updated ${hm(lastT + 60_000)}` : "Refresh"}
      </Button>
      <Button onClick={screenshot} data-hint="Save the map as PNG" disabled={!model}>
        <Icon.Download /> Screenshot
      </Button>
    </div>
  );

  const empty =
    !model || !summary ? (
      <div className="liqmap-empty">
        <EmptyState>
          {data.status === "loading" && "Loading the archive…"}
          {data.status === "unavailable" && `The liquidation map reads the exporter's archive: ${data.reason ?? "not available"}.`}
          {data.status === "error" && `Could not load the archive: ${data.reason ?? "unknown error"}.`}
          {data.status === "ready" && "No archived minutes yet."}
        </EmptyState>
      </div>
    ) : null;

  let tipBox: React.ReactNode = null;
  if (tip) {
    const left = tip.x > 360 ? tip.x - 336 : tip.x + 16;
    tipBox = (
      <div className="liqmap-tip" style={{ left, top: Math.max(8, tip.y - 150) }}>
        <div className="liqmap-tip-head">
          <strong>{mdhm(tip.time)}</strong>
          {tip.close !== null && tip.change !== null && (
            <span className={tip.change >= 0 ? "is-up" : "is-down"}>
              Close {priceText(tip.close)} {pctText(tip.change)}
            </span>
          )}
        </div>
        <div className="liqmap-tip-sub">
          <span>
            {tip.minutesBefore > 0 ? `${tip.minutesBefore >= 120 ? `${Math.round(tip.minutesBefore / 60)} h` : `${tip.minutesBefore} min`} before the latest · ` : ""}
            {tip.columnMin} min per column
          </span>
          <span>Step {priceText(tip.step)}</span>
        </div>
        <table className="liqmap-tip-grid">
          <thead>
            <tr>
              {tip.heads.map((head, i) => <th key={i}>{head}</th>)}
              <th />
            </tr>
          </thead>
          <tbody>
            {tip.rows.map((row, r) => (
              <tr key={r} className={row.current ? "is-row" : ""}>
                {row.cells.map((v, c) => {
                  const shade = v && tip.top > 0 ? Math.min(1, v / tip.top) : 0;
                  return (
                    <td key={c} className={row.current && c === 2 ? "is-cell" : ""} style={{ background: v ? `rgba(110, 206, 88, ${(0.08 + shade * 0.6).toFixed(2)})` : undefined }}>
                      {v === null ? "" : v > 0 ? formatCompact(v, v >= 1e7 ? 0 : 1) : "·"}
                    </td>
                  );
                })}
                <td className="liqmap-tip-price">{priceText(row.price)}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <dl className="liqmap-tip-facts">
          <dt>Liquidation level</dt>
          <dd>{usd(tip.level)}</dd>
          <dt className="is-long">Longs</dt>
          <dd>{usd(tip.longs)}</dd>
          <dt className="is-short">Shorts</dt>
          <dd>{usd(tip.shorts)}</dd>
          <dt>From price</dt>
          <dd>{pctText(tip.fromPrice)}</dd>
          <dt>Open from the price to here</dt>
          <dd>{usd(tip.openToHere)}</dd>
        </dl>
      </div>
    );
  }

  let side: React.ReactNode = null;
  if (model && summary) {
    const maxListed = Math.max(1, ...summary.shorts.map((l) => l.usd), ...summary.longs.map((l) => l.usd));
    const openTotal = summary.openLong + summary.openShort;
    const level = (l: KeyLevel, kind: "long" | "short") => (
      <div key={`${kind}${l.price}`} className="liqmap-level">
        <span className="liqmap-level-price">{priceText(l.price)}</span>
        <span className="liqmap-level-bar"><i className={`is-${kind}`} style={{ width: `${(l.usd / maxListed) * 100}%` }} /></span>
        <span className="liqmap-level-usd">{usd(l.usd)}</span>
        <span className="liqmap-level-pct">{pctText(l.pct)}</span>
      </div>
    );
    side = (
      <aside className="liqmap-side">
        <section className="liqmap-card">
          <header>
            <h3>Key liquidation levels</h3>
            <span>from price</span>
          </header>
          <div className="liqmap-group is-short">Above · short liquidations</div>
          {summary.shorts.map((l) => level(l, "short"))}
          {!summary.shorts.length && <div className="liqmap-none">None within {GRID_MARGIN * 100}%</div>}
          <div className="liqmap-group is-long">Below · long liquidations</div>
          {summary.longs.map((l) => level(l, "long"))}
          {!summary.longs.length && <div className="liqmap-none">None within {GRID_MARGIN * 100}%</div>}
        </section>
        <section className="liqmap-card">
          <header>
            <h3>Market overview</h3>
            <span>{sourceLabel}</span>
          </header>
          <div className="liqmap-total-label">Open liquidation levels (estimated)</div>
          <div className="liqmap-total">{usd(openTotal)}</div>
          <div className="liqmap-split">
            <i className="is-long" style={{ flex: summary.openLong || 0.0001 }} />
            <i className="is-short" style={{ flex: summary.openShort || 0.0001 }} />
          </div>
          <div className="liqmap-split-legend">
            <span className="is-long">Longs (below) {usd(summary.openLong)} · {openTotal ? Math.round((summary.openLong / openTotal) * 100) : 0}%</span>
            <span className="is-short">Shorts (above) {usd(summary.openShort)} · {openTotal ? Math.round((summary.openShort / openTotal) * 100) : 0}%</span>
          </div>
          <dl className="liqmap-facts">
            <dt>Reported in {range.label} (longs / shorts)</dt>
            <dd>{feeds.length ? `${usd(summary.reportedLong)} / ${usd(summary.reportedShort)}` : "no feed"}</dd>
            <dt>Estimated in {range.label} (longs / shorts)</dt>
            <dd>{`${usd(summary.sweptLong)} / ${usd(summary.sweptShort)}`}</dd>
            <dt>Largest level</dt>
            <dd>{usd(summary.largest)}</dd>
            <dt>Level step / column</dt>
            <dd>{`${priceText(summary.step)} / ${model.grid.columnMs / 60_000} min`}</dd>
            <dt>Archive since</dt>
            <dd>{mdhm(model.firstT)}</dd>
          </dl>
          <p className="liqmap-note">
            An estimate from open-interest changes over {settings.oiStep}-minute steps and assumed leverage ({settings.leverages.map((l) => `${l}×`).join(", ")}), not real orders.
            {" "}Reported liquidations come from {feeds.length ? feeds.map((v) => LIQ_VENUE_LABEL[v]).join(", ") : "none of the selected venues"}
            {feeds.includes("binance") ? "; Binance reports at most one a second" : ""}.
            {model.grid.approxMinutes > 0
              ? ` ${Math.round((model.grid.approxMinutes / Math.max(1, data.minutes.length)) * 100)}% of minutes carry the venue split over from an earlier minute.`
              : ""}
          </p>
        </section>
      </aside>
    );
  }

  return (
    <Panel
      title="Liquidation map"
      subtitle={`${SYMBOL} · estimated from open interest · ${sourceLabel}`}
      icon={<Icon.Flame />}
      actions={actions}
      className="liqmap-panel"
      bodyClassName="liqmap-panel-body"
    >
      <div className="liqmap-body">
        <div className="liqmap-chart">
          <div
            ref={containerRef}
            className="liqmap-canvas"
            onPointerDown={onPointerDown}
            onPointerMove={onPointerMove}
            onPointerUp={onPointerUp}
            onPointerLeave={() => setTip(null)}
            onDoubleClick={() => setUserView(null)}
          >
            <canvas ref={canvasRef} />
            {tipBox}
            {empty}
          </div>
        </div>
        {side}
      </div>
    </Panel>
  );
}
