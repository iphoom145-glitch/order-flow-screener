// ============================================================
// MARKET DATA MANAGER
// Manages adapter lifecycle, feeds data into the order-flow engine
// and dispatches batched, normalized events to the session store.
// ============================================================

"use client";

import { venueSupports, venuesForSelection } from "@/lib/adapters/capabilities";
import { acquireAdapter, releaseAdapter } from "@/lib/session/adapterPool";
import { aggregateBooks, computeBandObi } from "@/lib/aggregation/marketAggregation";
import type { BaseExchangeAdapter } from "@/lib/adapters/base";
import {
  getCandleOpenTime,
  createEmptyCandle,
  applyTradeToCandle,
  applyZScores,
  computeVolumeProfile,
  computeOBI,
} from "@/lib/engine/orderFlowEngine";
import {
  applyTradeToSession,
  createFlowBar,
  createSessionStats,
  resolveTickSize,
} from "@/lib/engine/analytics";
import { aggregateDerivatives, mergeDerivatives } from "@/lib/engine/derivatives";
import { mergeEarlierPart } from "@/lib/history/candleHistory";
import { MAX_CANDLES, type MarketDataBatch, type TerminalStore } from "@/lib/store/terminalStore";
import type { StoreApi } from "zustand";
import type {
  Venue,
  VenueSelection,
  Timeframe,
  MarketType,
  NormalizedTrade,
  NormalizedOrderBook,
  FootprintCandle,
  FootprintLevel,
  OBISnapshot,
  FlowBar,
  MarketTicker,
  SessionStats,
  VenueConnection,
  NormalizedLiquidation,
  DerivativesSnapshot,
  DerivativesAggregate,
  OpenInterestPoint,
  BigTrade,
} from "@/lib/types/market";
import { RingBuffer } from "@/lib/session/RingBuffer";
import { DepthHistory, bookSides, type DepthSide } from "@/lib/engine/depthHistory";
import { AbsorptionDetector, IcebergDetector, type MicroEvent } from "@/lib/engine/microstructure";
import { VenueTracker } from "@/lib/engine/venues";
import { SurfaceEngine } from "@/lib/engine/surfaces";
import { displaySymbol } from "@/lib/config/stocks";

const FLOW_BAR_MS = 1000;
const MAX_GAP_FILL_BARS = 120;
const FLUSH_INTERVAL_MS = 50;
const OI_SAMPLE_MS = 1000;
// Wait this long for every perp venue to report open interest before the
// summed series starts, so the total doesn't step up when a slow venue lands.
const OI_LOCK_GRACE_MS = 15_000;
const MAX_LIQUIDATION_AGE_MS = 60_000;
/** Prints at least this many × the session average are kept as big trades. */
export const BIG_TRADE_MIN_RATIO = 5;
/** Average print size needs this many trades before big-trade ratios mean anything. */
const BIG_TRADE_WARMUP_TRADES = 50;
/** Icebergs must trade at least this many × the average print. */
const ICEBERG_MIN_PRINT_RATIO = 10;
/** Executed prints kept for export (the visible tape keeps only 500). */
export const TAPE_LOG_SIZE = 20_000;
/** Venues connect one after another: a candle that opened this soon after the first print was not seen in full. */
const CONNECT_GRACE_MS = 15_000;

/** Receives every normalized event the manager accepts (used by the recorder). */
export interface MarketEventSink {
  trade(trade: NormalizedTrade, at: number): void;
  book(book: NormalizedOrderBook, at: number): void;
  liquidation(liquidation: NormalizedLiquidation, at: number): void;
  derivatives(snapshot: DerivativesSnapshot, at: number): void;
  seed(books: NormalizedOrderBook[], derivatives: DerivativesSnapshot[], at: number): void;
  depth(snapshot: { tick: number; index: Int32Array; size: Float32Array }, at: number): void;
  /** The market selection changed or the feed was torn down. */
  close(): void;
}

/** Sees every trade and liquidation the manager accepts (used by the snapshot exporter). */
export interface MarketObserver {
  trade?(trade: NormalizedTrade): void;
  liquidation?(liquidation: NormalizedLiquidation): void;
}

/**
 * One venue's resting orders within a band around its own mid. Venues are
 * kept apart because USD-quoted books (Deribit, Kraken) sit a USD/USDT basis
 * away from the USDT books, so a merged book is crossed and its mid misleads.
 */
export interface VenueDepth {
  venue: Venue;
  mid: number;
  bids: [price: number, size: number][];
  asks: [price: number, size: number][];
}

export interface ReplayConfig {
  venue: VenueSelection;
  symbol: string;
  marketType: MarketType;
  timeframe: Timeframe;
  imbalanceThreshold: number;
  selectedVenues: Venue[];
}

/** What the page shows, for matching recorded candles to it (see lib/history). */
export interface HistoryView {
  symbol: string;
  venue: VenueSelection;
  venues: Venue[];
  marketType: MarketType;
  timeframe: Timeframe;
  tick: number;
  /** Exchange time of the first print since the page subscribed. */
  firstTradeAt: number;
}

/** A finished candle recorded elsewhere; `full` when every minute of it was recorded. */
export interface RecordedCandle {
  candle: FootprintCandle;
  full: boolean;
}

function sameView(a: HistoryView, b: HistoryView): boolean {
  return (
    a.symbol === b.symbol &&
    a.venue === b.venue &&
    a.marketType === b.marketType &&
    a.timeframe === b.timeframe &&
    a.tick === b.tick &&
    a.firstTradeAt === b.firstTradeAt &&
    a.venues.length === b.venues.length &&
    a.venues.every((venue, i) => venue === b.venues[i])
  );
}

export class MarketDataManager {
  private readonly store: StoreApi<TerminalStore>;
  private adapters = new Map<Venue, BaseExchangeAdapter>();
  private books = new Map<Venue, NormalizedOrderBook>();
  private listeners = new Map<Venue, {
    tradeListener: (trade: NormalizedTrade) => void;
    bookListener: (book: NormalizedOrderBook) => void;
    statusListener: (conn: VenueConnection) => void;
    liquidationListener: (liquidation: NormalizedLiquidation) => void;
    derivativesListener: (snapshot: DerivativesSnapshot) => void;
  }>();
  private currentSymbol = "";
  private currentVenue: VenueSelection | null = null;
  private currentSelectedVenues: Venue[] = [];
  private currentMarketType: MarketType = "perpetual";
  private currentTimeframe: Timeframe = "5m";
  private currentTickSize = 10;
  private tickResolved = false;
  private currentImbalanceThreshold = 3;

  // Working candle state
  private currentCandleRef: FootprintCandle | null = null;
  private previousCandleRef: FootprintCandle | null = null; // last finalized candle, for late prints
  private allLevels: FootprintLevel[] = []; // rolling window for level z-score
  private cumulativeDelta = 0; // delta of all finalized candles
  private firstTradeAt = 0; // exchange time of the first print since subscribing
  private openSeeded = false; // recorded minutes were added to the open candle
  private pausedAt = 0; // wall time the feed was paused (hidden tab), 0 when running
  private pauseGaps: { from: number; to: number }[] = []; // when the paused feed missed prints

  // Flow bars & session
  private liveBar: FlowBar | null = null;
  private sessionCvd = 0;
  private session: SessionStats | null = null;

  private paused = false;
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingTrades: NormalizedTrade[] = [];
  private pendingOrderBook: NormalizedOrderBook | null = null;
  private pendingAggregatedBook: ReturnType<typeof aggregateBooks> = null;
  /** A venue's book changed since the merged book was last built (see mergeBooks). */
  private booksDirty = false;
  private lastBookTimestamp = 0;
  private pendingConnections = new Map<Venue, VenueConnection>();
  private pendingCandle: FootprintCandle | null = null;
  private profileDirty = false;
  private pendingTicker: MarketTicker | null = null;
  private pendingOBI: OBISnapshot | null = null;
  private pendingFlowBars: FlowBar[] = [];

  // Derivatives (perpetuals)
  private derivatives = new Map<Venue, DerivativesSnapshot>();
  private derivativesDirty = false;
  private pendingLiquidations: NormalizedLiquidation[] = [];
  private seenLiquidations = new Set<string>();
  private pendingOIPoints: OpenInterestPoint[] = [];
  private oiVenues: Set<Venue> | null = null;
  private secondTimer: ReturnType<typeof setInterval> | null = null;
  private subscribedAt = 0;
  private lastPrice = 0;

  // Big trades, export log, recording and replay
  private pendingBigTrades: BigTrade[] = [];
  private tapeLog = new RingBuffer<NormalizedTrade>(TAPE_LOG_SIZE);
  private recorder: MarketEventSink | null = null;
  private replaying = false;
  private replayClock = 0;
  private lastSecondSample = 0;

  // Microstructure
  /** One-second resting-liquidity snapshots for the heatmap (read by the footprint). */
  readonly depthHistory = new DepthHistory();
  private depthDirty = false;
  private absorption = new AbsorptionDetector(0);
  private icebergs = new IcebergDetector();
  private pendingMicro: MicroEvent[] = [];
  private venueTracker = new VenueTracker();
  /** One-second columns for the 3D surfaces view (read by SurfacesView). */
  readonly surfaces = new SurfaceEngine();
  private venueDirty = false;
  private lastVenueCopy = 0;
  private lastMid = 0;
  private observers = new Set<MarketObserver>();
  /** Wall time of the latest message of any kind from each subscribed venue. */
  private lastMessageAt = new Map<Venue, number>();
  /** Wall time when live; the replay's virtual time during a replay. */
  private clock = (): number => (this.replaying ? this.replayClock : Date.now());

  constructor(store: StoreApi<TerminalStore>) {
    this.store = store;
  }

  subscribe(
    venue: VenueSelection,
    symbol: string,
    marketType: MarketType,
    timeframe: Timeframe,
    tickSize: number,
    imbalanceThreshold: number,
    selectedVenues?: Venue[]
  ): void {
    // While a recording is replaying, the live feed stays disconnected.
    if (this.replaying) return;
    const venues = selectedVenues?.length
      ? selectedVenues
      : venuesForSelection(venue, marketType, symbol);
    if (!venues.length || venues.some((selected) => !venueSupports(selected, symbol, marketType))) {
      this.store.getState().updateConnection({
        venue: venues[0] ?? "bybit-futures",
        status: "error",
        lastHeartbeat: 0,
        reconnectAttempts: 0,
        error: `${venue} does not support ${displaySymbol(symbol)} ${marketType}`,
      });
      return;
    }
    if (
      this.adapters.size > 0 &&
      this.currentVenue === venue &&
      JSON.stringify(this.currentSelectedVenues) === JSON.stringify(venues) &&
      this.currentSymbol === symbol &&
      this.currentTimeframe === timeframe
    ) {
      return;
    }

    this.disconnect();

    this.currentVenue = venue;
    this.currentSelectedVenues = [...venues];
    this.currentSymbol = symbol;
    this.currentMarketType = marketType;
    this.currentTimeframe = timeframe;
    this.currentTickSize = tickSize;
    this.tickResolved = false;
    this.currentImbalanceThreshold = imbalanceThreshold;

    for (const selectedVenue of venues) {
      const adapter = acquireAdapter(selectedVenue, symbol, marketType);
      if (!adapter) continue;
      const tradeListener = (trade: NormalizedTrade) => this.onTrade(trade);
      const bookListener = (book: NormalizedOrderBook) => this.onOrderBook(book);
      const statusListener = (conn: VenueConnection) => {
        this.pendingConnections.set(conn.venue, conn);
        this.scheduleFlush();
      };
      const liquidationListener = (liquidation: NormalizedLiquidation) => this.onLiquidation(liquidation);
      const derivativesListener = (snapshot: DerivativesSnapshot) => this.onDerivatives(snapshot);
      adapter.on("trade", tradeListener);
      adapter.on("orderbook", bookListener);
      adapter.on("status", statusListener);
      adapter.on("liquidation", liquidationListener);
      adapter.on("derivatives", derivativesListener);
      this.adapters.set(selectedVenue, adapter);
      this.listeners.set(selectedVenue, { tradeListener, bookListener, statusListener, liquidationListener, derivativesListener });
      // A pooled adapter may already be open (another view holds it), so its
      // "live" event has already fired: start from its current status.
      this.pendingConnections.set(selectedVenue, adapter.getStatus());
    }
    this.scheduleFlush();

    this.surfaces.setVenues(venues);
    this.subscribedAt = Date.now();
    this.secondTimer = setInterval(() => this.sampleSecond(Date.now()), OI_SAMPLE_MS);
  }

  /** Once-a-second work: open interest, depth snapshot, iceberg confirmation, venue stats. */
  private sampleSecond(now: number): void {
    if (this.paused && !this.replaying) return;
    const openInterest = this.currentMarketType === "perpetual" ? this.sampleOpenInterest(now) : null;
    const sides: DepthSide[] = [];
    for (const [venue, book] of this.books) sides.push(this.adapters.get(venue)?.depthSides?.() ?? bookSides(book));
    // The merged book and its mid are built lazily (mergeBooks); bring them up to date first.
    this.mergeBooks();
    const mid = this.lastMid || this.lastPrice;
    this.surfaces.sample(now, {
      sides,
      mid,
      derivatives: [...this.derivatives.values()],
      openInterest,
      lastPrice: this.lastPrice,
    });
    // Live: sample each venue's full in-memory book. Replay: depth comes from recorded snapshots.
    if (!this.replaying && this.tickResolved && sides.length) {
      const snapshot = this.depthHistory.add(now, sides, this.currentTickSize, mid);
      if (snapshot) {
        this.depthDirty = true;
        this.recorder?.depth({ tick: this.currentTickSize, index: snapshot.index, size: snapshot.size }, now);
      }
    }
    if (this.session && this.session.trades >= BIG_TRADE_WARMUP_TRADES) {
      const average = this.session.volume / this.session.trades;
      const found = this.icebergs.evaluate(this.trackTime(), average * ICEBERG_MIN_PRINT_RATIO);
      if (found.length) this.pendingMicro.push(...found);
    }
    this.scheduleFlush();
  }

  /** Exchange-time "now" for detectors that compare against trade timestamps. */
  private trackTime(): number {
    return this.session ? Math.max(this.clock(), this.session.startTime) : this.clock();
  }

  // ─── Recorded history ──────────────────────────────────────────
  /** The live view, once its first print has set the price step; null while replaying. */
  historyView(): HistoryView | null {
    if (this.replaying || !this.tickResolved || !this.currentVenue || !this.currentCandleRef) return null;
    return {
      symbol: this.currentSymbol,
      venue: this.currentVenue,
      venues: [...this.currentSelectedVenues],
      marketType: this.currentMarketType,
      timeframe: this.currentTimeframe,
      tick: this.currentTickSize,
      firstTradeAt: this.firstTradeAt,
    };
  }

  /** The page took every print of `candle`: it was connected and not paused for all of it. */
  private seenInFull(candle: FootprintCandle): boolean {
    if (!this.firstTradeAt || candle.openTime < this.firstTradeAt + CONNECT_GRACE_MS) return false;
    return !this.pauseGaps.some((gap) => gap.from <= candle.closeTime && gap.to >= candle.openTime);
  }

  /**
   * Merges finished candles recorded elsewhere (see lib/history) into the
   * chart. A recorded candle fills a gap, and replaces the page's own copy
   * when the page did not see that candle in full (it joined late or was
   * paused) and the record is complete. The open candle stays live: `open`,
   * the recorded minutes of it from before the page's first print, is added
   * to it once. CVD is counted again from the oldest candle. Returns whether
   * anything changed.
   */
  applyHistory(view: HistoryView, closed: RecordedCandle[], open: FootprintCandle | null = null): boolean {
    const current = this.historyView();
    if (!current || !sameView(current, view)) return false;
    const live = this.currentCandleRef!;
    const own = this.store.getState().candles;
    const byTime = new Map(own.map((candle) => [candle.openTime, candle]));
    const recorded: FootprintCandle[] = [];
    for (const { candle, full } of closed) {
      if (candle.openTime >= live.openTime) continue;
      const mine = byTime.get(candle.openTime);
      if (mine && (!full || this.seenInFull(mine))) continue;
      const copy = { ...candle, complete: true };
      byTime.set(candle.openTime, copy);
      recorded.push(copy);
    }
    let merged = false;
    if (open && !this.openSeeded) {
      this.openSeeded = true;
      if (open.openTime === live.openTime && open.tradeCount > 0) {
        mergeEarlierPart(live, open, this.currentImbalanceThreshold);
        merged = true;
      }
    }
    if (!recorded.length && !merged) return false;

    if (recorded.length) {
      const window = [...recorded.flatMap((candle) => [...candle.levels.values()]), ...this.allLevels].slice(-3000);
      for (const candle of recorded) applyZScores(candle, window);
      this.allLevels = window;
    }

    let cvd = 0;
    const candles = [...byTime.values()]
      .sort((a, b) => a.openTime - b.openTime)
      .slice(-MAX_CANDLES)
      .map((candle) => {
        cvd += candle.delta;
        return candle.cumulativeDelta === cvd ? candle : { ...candle, cumulativeDelta: cvd };
      });
    // Late prints amend only the page's own copy of the newest candle; once
    // that copy is replaced or no longer newest, a late print for it would
    // land on a recorded candle that already counts it.
    const previous = this.previousCandleRef;
    if (
      previous &&
      (recorded.some((candle) => candle.openTime === previous.openTime) || candles[candles.length - 1]?.openTime !== previous.openTime)
    ) {
      this.previousCandleRef = null;
    }
    this.cumulativeDelta = cvd;
    live.cumulativeDelta = cvd + live.delta;
    this.store.getState().setCandles(candles);
    this.pendingCandle = { ...live };
    this.profileDirty = true;
    this.scheduleFlush();
    return true;
  }

  // ─── Recording ─────────────────────────────────────────────────
  setRecorder(recorder: MarketEventSink | null): void {
    this.recorder = recorder;
    if (recorder) recorder.seed([...this.books.values()], [...this.derivatives.values()], this.clock());
  }

  get isRecording(): boolean {
    return this.recorder !== null;
  }

  get tapeLogSize(): number {
    return this.tapeLog.size;
  }

  /** Executed prints for export, newest first. */
  getTapeLog(): NormalizedTrade[] {
    return this.tapeLog.newestFirst();
  }

  // ─── Observers (snapshot exporter) ─────────────────────────────
  /** Register an observer of accepted trades and liquidations; returns a function that removes it. */
  addObserver(observer: MarketObserver): () => void {
    this.observers.add(observer);
    return () => {
      this.observers.delete(observer);
    };
  }

  /** Wall time of the latest message from each subscribed venue (absent until its first one). */
  venueLastMessage(): ReadonlyMap<Venue, number> {
    return this.lastMessageAt;
  }

  /**
   * Each venue's resting orders within ±`band` (a fraction, 0.01 = 1%) of its
   * own mid, from the deepest book its adapter holds. Venues without a
   * two-sided, uncrossed book are left out.
   */
  bookDepth(band: number): VenueDepth[] {
    const out: VenueDepth[] = [];
    for (const [venue, book] of this.books) {
      const sides = this.adapters.get(venue)?.depthSides?.() ?? bookSides(book);
      let bestBid = 0;
      let bestAsk = Infinity;
      for (const [price, size] of sides.bids) if (size > 0 && price > bestBid) bestBid = price;
      for (const [price, size] of sides.asks) if (size > 0 && price < bestAsk) bestAsk = price;
      if (!(bestBid > 0) || !Number.isFinite(bestAsk) || bestBid >= bestAsk) continue;
      const mid = (bestBid + bestAsk) / 2;
      const lo = mid * (1 - band);
      const hi = mid * (1 + band);
      const bids: [number, number][] = [];
      const asks: [number, number][] = [];
      for (const [price, size] of sides.bids) if (size > 0 && price >= lo) bids.push([price, size]);
      for (const [price, size] of sides.asks) if (size > 0 && price <= hi) asks.push([price, size]);
      out.push({ venue, mid, bids, asks });
    }
    return out;
  }

  /** An observer that throws must not break the feed. */
  private observe(deliver: (observer: MarketObserver) => void): void {
    for (const observer of this.observers) {
      try {
        deliver(observer);
      } catch (error) {
        console.warn("[market-observer]", error);
      }
    }
  }

  // ─── Replay ────────────────────────────────────────────────────
  /** Tear down the live feed and reset state so recorded events can be fed in. */
  beginReplay(config: ReplayConfig, startTime: number): void {
    this.replaying = false;
    this.disconnect();
    this.replaying = true;
    this.replayClock = startTime;
    this.lastSecondSample = Math.floor(startTime / OI_SAMPLE_MS) * OI_SAMPLE_MS;
    this.subscribedAt = startTime;
    this.currentVenue = config.venue;
    this.currentSelectedVenues = [...config.selectedVenues];
    this.currentSymbol = config.symbol;
    this.currentMarketType = config.marketType;
    this.currentTimeframe = config.timeframe;
    this.currentImbalanceThreshold = config.imbalanceThreshold;
    this.tickResolved = false;
    this.surfaces.setVenues(config.selectedVenues);
  }

  /** Feed one recorded event; `at` is its original arrival time. */
  ingest(kind: "t" | "b" | "l" | "d" | "h", payload: unknown, at: number): void {
    if (!this.replaying) return;
    this.advanceClock(at);
    if (kind === "h") {
      const depth = payload as { tick: number; index: Int32Array; size: Float32Array };
      if (this.depthHistory.addSnapshot(at, depth.index, depth.size, depth.tick)) this.depthDirty = true;
      this.scheduleFlush();
      return;
    }
    if (kind === "t") this.onTrade(payload as NormalizedTrade);
    else if (kind === "b") this.onOrderBook(payload as NormalizedOrderBook);
    else if (kind === "l") this.onLiquidation(payload as NormalizedLiquidation);
    else this.onDerivatives(payload as DerivativesSnapshot);
  }

  /** Move the virtual clock forward, running the once-a-second work for each second crossed. */
  advanceClock(time: number): void {
    if (!this.replaying || time <= this.replayClock) return;
    this.replayClock = time;
    const target = Math.floor(time / OI_SAMPLE_MS) * OI_SAMPLE_MS;
    // Bound the catch-up after a long gap in the recording.
    let next = Math.max(this.lastSecondSample + OI_SAMPLE_MS, target - 120 * OI_SAMPLE_MS);
    for (; next <= target; next += OI_SAMPLE_MS) this.sampleSecond(next);
    this.lastSecondSample = target;
  }

  /** Flush whatever is pending right away (used after a fast-forward). */
  flushNow(): void {
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.flushTimer = null;
    this.flush();
  }

  endReplay(): void {
    if (!this.replaying) return;
    this.disconnect();
    this.replaying = false;
    this.currentVenue = null;
    this.currentSelectedVenues = [];
    this.currentSymbol = "";
  }

  get isReplaying(): boolean {
    return this.replaying;
  }

  disconnect(): void {
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.flushTimer = null;
    this.pendingTrades = [];
    this.pendingOrderBook = null;
    this.pendingAggregatedBook = null;
    this.booksDirty = false;
    this.lastBookTimestamp = 0;
    this.pendingCandle = null;
    this.profileDirty = false;
    this.pendingTicker = null;
    this.pendingOBI = null;
    this.pendingFlowBars = [];
    this.pendingConnections.clear();
    if (this.secondTimer) clearInterval(this.secondTimer);
    this.secondTimer = null;
    this.depthHistory.clear();
    this.depthDirty = false;
    this.lastMid = 0;
    this.absorption = new AbsorptionDetector(0);
    this.icebergs.reset();
    this.pendingMicro = [];
    this.venueTracker.clear();
    this.venueDirty = false;
    this.surfaces.clear();
    this.derivatives.clear();
    this.derivativesDirty = false;
    this.pendingLiquidations = [];
    this.seenLiquidations.clear();
    this.pendingOIPoints = [];
    this.oiVenues = null;
    this.lastPrice = 0;
    this.pendingBigTrades = [];
    this.tapeLog.clear();
    if (this.recorder) {
      const recorder = this.recorder;
      this.recorder = null;
      recorder.close();
    }
    for (const [venue, adapter] of this.adapters) {
      const listeners = this.listeners.get(venue);
      if (listeners) {
        adapter.removeListener("trade", listeners.tradeListener);
        adapter.removeListener("orderbook", listeners.bookListener);
        adapter.removeListener("status", listeners.statusListener);
        adapter.removeListener("liquidation", listeners.liquidationListener);
        adapter.removeListener("derivatives", listeners.derivativesListener);
      }
      releaseAdapter(venue, this.currentSymbol, this.currentMarketType);
    }
    this.adapters.clear();
    this.listeners.clear();
    this.books.clear();
    this.lastMessageAt.clear();
    this.currentCandleRef = null;
    this.previousCandleRef = null;
    this.allLevels = [];
    this.cumulativeDelta = 0;
    this.firstTradeAt = 0;
    this.openSeeded = false;
    this.pauseGaps = [];
    if (this.pausedAt) this.pausedAt = Date.now();
    this.liveBar = null;
    this.sessionCvd = 0;
    this.session = null;
    this.store.getState().resetMarketData();
  }

  private get primaryVenue(): Venue | undefined {
    return this.currentSelectedVenues[0];
  }

  private onTrade(trade: NormalizedTrade): void {
    this.lastMessageAt.set(trade.venue, Date.now());
    if (this.paused && !this.replaying) return;
    if (!Number.isFinite(trade.price) || trade.price <= 0) return;
    if (!this.firstTradeAt) this.firstTradeAt = trade.timestamp;
    this.recorder?.trade(trade, this.clock());
    if (this.observers.size) this.observe((o) => o.trade?.(trade));
    const store = this.store.getState();
    this.lastPrice = trade.price;

    // Footprint rows are sized from the instrument's price on the first print.
    if (!this.tickResolved) {
      this.tickResolved = true;
      this.currentTickSize = resolveTickSize(trade.price, this.currentMarketType);
      if (store.tickSize !== this.currentTickSize) store.setTickSize(this.currentTickSize);
      this.absorption.setTick(this.currentTickSize);
    }

    const absorbed = this.absorption.onTrade(trade);
    if (absorbed.length) this.pendingMicro.push(...absorbed);
    this.icebergs.onTrade(trade, this.books.get(trade.venue));
    this.venueTracker.onTrade(trade);
    this.venueDirty = true;

    const candleOpenTime = getCandleOpenTime(trade.timestamp, this.currentTimeframe);

    // Candles only ever move forward. With several venues aggregated, a slower
    // one (HTX runs ~2-3 s behind) still sends prints stamped before the
    // current candle opened. Reopening the old candle for them used to split
    // the chart into alternating duplicate columns at every boundary.
    if (this.currentCandleRef && candleOpenTime < this.currentCandleRef.openTime) {
      this.onLatePrint(trade, candleOpenTime);
      return;
    }

    if (!this.currentCandleRef || this.currentCandleRef.openTime !== candleOpenTime) {
      if (this.currentCandleRef) {
        const finalized = { ...this.currentCandleRef, complete: true };
        this.cumulativeDelta += finalized.delta;
        finalized.cumulativeDelta = this.cumulativeDelta;
        store.finalizeCandle(finalized);
        this.previousCandleRef = finalized;

        for (const level of finalized.levels.values()) this.allLevels.push(level);
        if (this.allLevels.length > 5000) this.allLevels = this.allLevels.slice(-3000);
      }
      this.currentCandleRef = createEmptyCandle(candleOpenTime, this.currentTimeframe);
    }

    this.currentCandleRef = applyTradeToCandle(
      this.currentCandleRef,
      trade,
      this.currentTickSize,
      this.currentImbalanceThreshold
    );
    this.currentCandleRef.cumulativeDelta = this.cumulativeDelta + this.currentCandleRef.delta;

    if (this.allLevels.length > 1) applyZScores(this.currentCandleRef, this.allLevels);

    // Session statistics & VWAP
    if (!this.session) this.session = createSessionStats(trade.timestamp, trade.price);
    applyTradeToSession(
      this.session,
      trade.price,
      trade.quantity,
      trade.side,
      Math.max(0, trade.localTimestamp - trade.timestamp)
    );
    this.currentCandleRef.vwap = this.session.vwap;
    this.currentCandleRef.vwapStd = this.session.vwapStd;

    // Big prints relative to the session's average print size so far.
    if (this.session.trades >= BIG_TRADE_WARMUP_TRADES) {
      const average = this.session.volume / this.session.trades;
      const ratio = average > 0 ? trade.quantity / average : 0;
      if (ratio >= BIG_TRADE_MIN_RATIO) this.pendingBigTrades.push({ ...trade, ratio });
    }
    this.tapeLog.push(trade);
    this.surfaces.onTrade(trade.price, trade.quantity, trade.side);

    this.updateFlowBar(trade);

    this.pendingCandle = { ...this.currentCandleRef };
    this.profileDirty = true;

    const candle = this.currentCandleRef;
    this.pendingTicker = {
      venue: trade.venue,
      symbol: trade.symbol,
      price: trade.price,
      open: candle.open,
      high: candle.high,
      low: candle.low,
      change: trade.price - candle.open,
      changePct: candle.open ? ((trade.price - candle.open) / candle.open) * 100 : 0,
      volume: candle.volume,
      timestamp: trade.timestamp,
    };

    this.pendingTrades.push(trade);
    this.scheduleFlush();
  }

  /**
   * A print stamped before the current candle opened. If it belongs to the
   * candle that just closed, amend that candle so its footprint, delta and
   * CVD stay right; anything older is too stale to place and stays off the
   * footprint. Either way it still counts for the session, tape and flow bars.
   */
  private onLatePrint(trade: NormalizedTrade, candleOpenTime: number): void {
    const store = this.store.getState();
    const previous = this.previousCandleRef;
    if (previous && previous.openTime === candleOpenTime) {
      applyTradeToCandle(previous, trade, this.currentTickSize, this.currentImbalanceThreshold);
      const signed = trade.side === "buy" ? trade.quantity : -trade.quantity;
      this.cumulativeDelta += signed;
      previous.cumulativeDelta = this.cumulativeDelta;
      store.amendLastCandle(previous);
      const current = this.currentCandleRef!;
      current.cumulativeDelta = this.cumulativeDelta + current.delta;
      this.pendingCandle = { ...current };
      this.profileDirty = true;
    }

    if (!this.session) this.session = createSessionStats(trade.timestamp, trade.price);
    applyTradeToSession(this.session, trade.price, trade.quantity, trade.side, Math.max(0, trade.localTimestamp - trade.timestamp));
    if (this.session.trades >= BIG_TRADE_WARMUP_TRADES) {
      const average = this.session.volume / this.session.trades;
      const ratio = average > 0 ? trade.quantity / average : 0;
      if (ratio >= BIG_TRADE_MIN_RATIO) this.pendingBigTrades.push({ ...trade, ratio });
    }
    this.tapeLog.push(trade);
    this.surfaces.onTrade(trade.price, trade.quantity, trade.side);
    this.updateFlowBar(trade);
    this.pendingTrades.push(trade);
    this.scheduleFlush();
  }

  /** Accumulate the trade into fixed 1-second flow bars, filling empty seconds. */
  private updateFlowBar(trade: NormalizedTrade): void {
    const bucket = Math.floor(trade.timestamp / FLOW_BAR_MS) * FLOW_BAR_MS;
    if (this.liveBar && bucket < this.liveBar.time) {
      // Late print from a slower venue — fold it into the current bar.
    } else if (!this.liveBar || bucket > this.liveBar.time) {
      if (this.liveBar) {
        const previous = this.liveBar;
        this.pendingFlowBars.push(previous);
        const missing = Math.min(MAX_GAP_FILL_BARS, (bucket - previous.time) / FLOW_BAR_MS - 1);
        for (let i = 1; i <= missing; i++) {
          this.pendingFlowBars.push(
            createFlowBar(previous.time + i * FLOW_BAR_MS, previous.close, previous.cvd)
          );
        }
      }
      this.liveBar = createFlowBar(bucket, trade.price, this.sessionCvd);
    }

    const bar = this.liveBar!;
    const signed = trade.side === "buy" ? trade.quantity : -trade.quantity;
    this.sessionCvd += signed;
    bar.high = Math.max(bar.high, trade.price);
    bar.low = Math.min(bar.low, trade.price);
    bar.close = trade.price;
    bar.volume += trade.quantity;
    if (trade.side === "buy") bar.buyVolume += trade.quantity;
    else bar.sellVolume += trade.quantity;
    bar.trades += 1;
    bar.cvd = this.sessionCvd;
  }

  private onOrderBook(book: NormalizedOrderBook): void {
    this.lastMessageAt.set(book.venue, Date.now());
    if (this.paused && !this.replaying) return;
    this.recorder?.book(book, this.clock());

    this.books.set(book.venue, book);
    this.icebergs.onBook(book);
    // The merged book, its OBI and the mid are read only when the next batch
    // goes out and by the once-a-second depth sample, so they are built then
    // (mergeBooks), from each venue's latest book: the same result as building
    // them here, without doing it for every update (Kraken Futures alone sends
    // ~900 a second, one level each).
    this.booksDirty = true;
    this.lastBookTimestamp = book.timestamp;
    // The single-venue book always tracks the primary venue so it doesn't
    // jump between exchanges when several are subscribed.
    if (book.venue === this.primaryVenue || !this.primaryVenue) {
      this.pendingOrderBook = book;
    }
    this.scheduleFlush();
  }

  /** Build the merged book, its OBI and the mid from each venue's latest book, if one changed. */
  private mergeBooks(): void {
    if (!this.booksDirty) return;
    this.booksDirty = false;
    const aggregate = aggregateBooks(this.books);
    if (!aggregate) return;
    const { bidVolume, askVolume } = computeBandObi(this.books, aggregate);
    this.pendingOBI = {
      timestamp: this.lastBookTimestamp,
      value: computeOBI(bidVolume, askVolume),
      bidVolume,
      askVolume,
    };
    this.pendingAggregatedBook = aggregate;
    if (aggregate.midPrice > 0) this.lastMid = aggregate.midPrice;
  }

  private onLiquidation(liquidation: NormalizedLiquidation): void {
    this.lastMessageAt.set(liquidation.venue, Date.now());
    if (!this.replaying && (this.paused || !this.adapters.has(liquidation.venue))) return;
    // Some feeds (OKX) replay the last known liquidation long after the fact,
    // and snapshot-style feeds can repeat a record; keep only fresh, unseen ones.
    if (liquidation.timestamp < this.clock() - MAX_LIQUIDATION_AGE_MS) return;
    if (this.seenLiquidations.has(liquidation.id)) return;
    this.seenLiquidations.add(liquidation.id);
    if (this.seenLiquidations.size > 10_000) {
      this.seenLiquidations = new Set([...this.seenLiquidations].slice(-5_000));
    }
    this.recorder?.liquidation(liquidation, this.clock());
    if (this.observers.size) this.observe((o) => o.liquidation?.(liquidation));
    this.pendingLiquidations.push(liquidation);
    this.scheduleFlush();
  }

  private onDerivatives(update: DerivativesSnapshot): void {
    this.lastMessageAt.set(update.venue, Date.now());
    if (!this.replaying && (this.paused || !this.adapters.has(update.venue))) return;
    const merged = mergeDerivatives(this.derivatives.get(update.venue), update);
    this.derivatives.set(update.venue, merged);
    this.recorder?.derivatives(merged, this.clock());
    this.derivativesDirty = true;
    this.scheduleFlush();
  }

  private computeDerivatives(): DerivativesAggregate | null {
    return aggregateDerivatives(
      [...this.derivatives.values()],
      this.primaryVenue,
      this.lastPrice || undefined,
      this.oiVenues ?? undefined
    );
  }

  /** Sample summed open interest once a second, against the last traded price. Returns it, or null. */
  private sampleOpenInterest(now: number): number | null {
    if ((this.paused && !this.replaying) || !this.lastPrice) return null;
    const reporting = [...this.derivatives.values()].filter((s) => s.openInterest !== undefined).map((s) => s.venue);
    if (!this.oiVenues) {
      const allReported = this.currentSelectedVenues.every((v) => reporting.includes(v));
      if (!reporting.length || (!allReported && now - this.subscribedAt < OI_LOCK_GRACE_MS)) return null;
      this.oiVenues = new Set(reporting);
      this.derivativesDirty = true;
    }
    const aggregate = this.computeDerivatives();
    if (aggregate?.openInterest == null) return null;
    this.pendingOIPoints.push({
      time: Math.floor(now / OI_SAMPLE_MS) * OI_SAMPLE_MS,
      openInterest: aggregate.openInterest,
      price: this.lastPrice,
    });
    this.scheduleFlush();
    return aggregate.openInterest;
  }

  pause(): void {
    if (!this.paused) this.pausedAt = Date.now();
    this.paused = true;
  }

  resume(): void {
    if (this.paused && this.pausedAt) {
      this.pauseGaps.push({ from: this.pausedAt, to: Date.now() });
      if (this.pauseGaps.length > 100) this.pauseGaps.shift();
    }
    this.pausedAt = 0;
    this.paused = false;
    this.scheduleFlush();
  }

  private scheduleFlush(): void {
    if (this.flushTimer || (this.paused && !this.replaying)) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      this.flush();
    }, FLUSH_INTERVAL_MS);
  }

  private flush(): void {
    this.mergeBooks();
    const store = this.store.getState();
    const volumeProfile =
      this.profileDirty && this.currentCandleRef
        ? computeVolumeProfile([...store.candles, this.currentCandleRef], store.valueAreaPct)
        : null;
    const batch: MarketDataBatch = {
      trades: this.pendingTrades,
      orderBook: this.pendingOrderBook,
      aggregatedBook: this.pendingAggregatedBook,
      candle: this.pendingCandle,
      volumeProfile,
      ticker: this.pendingTicker,
      obi: this.pendingOBI,
      flowBars: this.pendingFlowBars,
      liveBar: this.liveBar ? { ...this.liveBar } : null,
      session: this.session ? { ...this.session } : null,
      connections: [...this.pendingConnections.values()],
      liquidations: this.pendingLiquidations,
      derivatives: this.derivativesDirty ? this.computeDerivatives() : null,
      oiPoints: this.pendingOIPoints,
        bigTrades: this.pendingBigTrades,
        clock: this.clock(),
      depthVersion: this.depthDirty ? this.depthHistory.version : 0,
      microEvents: this.pendingMicro,
      // Per-venue buckets are only worth copying when several venues are compared.
      venueBuckets: this.venueDirty && this.currentSelectedVenues.length > 1 && this.lastVenueCopy + 1000 <= this.clock()
        ? ((this.lastVenueCopy = this.clock()), this.venueTracker.snapshot())
        : null,
    };
    store.applyMarketDataBatch(batch);
    this.pendingTrades = [];
    this.pendingOrderBook = null;
    this.pendingAggregatedBook = null;
    this.pendingCandle = null;
    this.profileDirty = false;
    this.pendingTicker = null;
    this.pendingOBI = null;
    this.pendingFlowBars = [];
    this.pendingConnections.clear();
    this.pendingLiquidations = [];
    this.pendingOIPoints = [];
    this.pendingBigTrades = [];
    this.derivativesDirty = false;
    this.depthDirty = false;
    this.pendingMicro = [];
    if (batch.venueBuckets) this.venueDirty = false;
  }
}
