import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";
import { DEFAULT_TIERS } from "./model";
import { LIQ_VENUES, type LiqVenue } from "./types";
import type { RampName } from "./colors";

// ─── Liquidation map settings, remembered in this browser ────────

export const LIQ_RANGES = [
  { value: "12h", label: "12H", ms: 12 * 3_600_000 },
  { value: "24h", label: "24H", ms: 24 * 3_600_000 },
  { value: "3d", label: "3D", ms: 3 * 86_400_000 },
  { value: "7d", label: "7D", ms: 7 * 86_400_000 },
] as const;
export type LiqRange = (typeof LIQ_RANGES)[number]["value"];
export const LIQ_LEVERAGES: readonly number[] = DEFAULT_TIERS.map((t) => t.leverage);
/** Minutes over which open-interest changes count as new or closed positions. */
export const LIQ_OI_STEPS: readonly number[] = [5, 15, 60];
export const LIQ_RAMPS: readonly { value: RampName; label: string }[] = [
  { value: "viridis", label: "Viridis" },
  { value: "heat", label: "Heat" },
];

export interface LiqMapSettings {
  range: LiqRange;
  /** Venues whose open interest counts; all ten = All perps. */
  venues: LiqVenue[];
  leverages: number[];
  oiStep: number;
  ramp: RampName;
  /** Top of the colour scale as a share of the largest visible cell (0.05–1). */
  intensity: number;
  /** Dots for the liquidations the feeds reported. */
  reported: boolean;
}

export const DEFAULT_LIQ_SETTINGS: LiqMapSettings = {
  range: "24h",
  venues: [...LIQ_VENUES],
  leverages: [...LIQ_LEVERAGES],
  oiStep: 15,
  ramp: "viridis",
  intensity: 0.7,
  reported: true,
};

/** Keep only what checks out; anything else falls back to the default. */
export function sanitizeLiqSettings(value: unknown): LiqMapSettings {
  const p = (value && typeof value === "object" ? value : {}) as Partial<LiqMapSettings>;
  const venues = Array.isArray(p.venues) ? LIQ_VENUES.filter((v) => p.venues!.includes(v)) : [];
  const leverages = Array.isArray(p.leverages) ? LIQ_LEVERAGES.filter((l) => p.leverages!.includes(l)) : [];
  return {
    range: LIQ_RANGES.some((r) => r.value === p.range) ? (p.range as LiqRange) : DEFAULT_LIQ_SETTINGS.range,
    venues: venues.length ? venues : [...DEFAULT_LIQ_SETTINGS.venues],
    leverages: leverages.length ? leverages : [...DEFAULT_LIQ_SETTINGS.leverages],
    oiStep: typeof p.oiStep === "number" && LIQ_OI_STEPS.includes(p.oiStep) ? p.oiStep : DEFAULT_LIQ_SETTINGS.oiStep,
    ramp: LIQ_RAMPS.some((r) => r.value === p.ramp) ? (p.ramp as RampName) : DEFAULT_LIQ_SETTINGS.ramp,
    intensity: typeof p.intensity === "number" && p.intensity >= 0.05 && p.intensity <= 1 ? p.intensity : DEFAULT_LIQ_SETTINGS.intensity,
    reported: typeof p.reported === "boolean" ? p.reported : DEFAULT_LIQ_SETTINGS.reported,
  };
}

interface LiqMapSettingsStore extends LiqMapSettings {
  update: (patch: Partial<LiqMapSettings>) => void;
}

export const useLiqMapSettings = create<LiqMapSettingsStore>()(
  persist(
    (set) => ({
      ...DEFAULT_LIQ_SETTINGS,
      update: (patch) => set((s) => sanitizeLiqSettings({ ...s, ...patch })),
    }),
    {
      name: "oft-liqmap",
      version: 1,
      storage: createJSONStorage(() => localStorage),
      // Hydrated after mount (see LiquidationMap) so server markup stays stable.
      skipHydration: true,
      partialize: (s) => ({ range: s.range, venues: s.venues, leverages: s.leverages, oiStep: s.oiStep, ramp: s.ramp, intensity: s.intensity, reported: s.reported }),
      merge: (persisted, current) => ({ ...current, ...sanitizeLiqSettings(persisted) }),
    }
  )
);
