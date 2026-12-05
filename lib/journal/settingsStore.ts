import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

// ─── Journal defaults, remembered in this browser ─────────────────
// A new position starts from these; each trade keeps its own copy.

export type DashboardSubTab = "journal";
export type JournalFilter = "all" | "active" | "closed";

export interface JournalSettings {
  subTab: DashboardSubTab;
  filter: JournalFilter;
  accountUSD: number;
  /** Percent of the account risked per trade. */
  riskPct: number;
  /** Fee per side, percent of notional. */
  feePct: number;
  /** Where a new stop starts, percent from the entry. */
  stopPct: number;
  /** Where a new target starts, as a multiple of the stop distance. */
  rr: number;
}

export const DEFAULT_JOURNAL_SETTINGS: JournalSettings = {
  subTab: "journal",
  filter: "all",
  accountUSD: 10_000,
  riskPct: 1,
  feePct: 0.05,
  stopPct: 0.5,
  rr: 2,
};

const between = (v: unknown, lo: number, hi: number, fallback: number) => (typeof v === "number" && v >= lo && v <= hi ? v : fallback);

export function sanitizeJournalSettings(value: unknown): JournalSettings {
  const p = (value && typeof value === "object" ? value : {}) as Partial<JournalSettings>;
  const d = DEFAULT_JOURNAL_SETTINGS;
  return {
    subTab: "journal",
    filter: p.filter === "active" || p.filter === "closed" ? p.filter : "all",
    accountUSD: between(p.accountUSD, 0, 1e12, d.accountUSD),
    riskPct: between(p.riskPct, 0.01, 100, d.riskPct),
    feePct: between(p.feePct, 0, 1, d.feePct),
    stopPct: between(p.stopPct, 0.01, 50, d.stopPct),
    rr: between(p.rr, 0.1, 50, d.rr),
  };
}

interface JournalSettingsStore extends JournalSettings {
  update: (patch: Partial<JournalSettings>) => void;
}

export const useJournalSettings = create<JournalSettingsStore>()(
  persist(
    (set) => ({
      ...DEFAULT_JOURNAL_SETTINGS,
      update: (patch) => set((s) => sanitizeJournalSettings({ ...s, ...patch })),
    }),
    {
      name: "oft-journal",
      version: 1,
      storage: createJSONStorage(() => localStorage),
      // Hydrated after mount (see DashboardTab) so server markup stays stable.
      skipHydration: true,
      partialize: (s) => ({ filter: s.filter, accountUSD: s.accountUSD, riskPct: s.riskPct, feePct: s.feePct, stopPct: s.stopPct, rr: s.rr }),
      merge: (persisted, current) => ({ ...current, ...sanitizeJournalSettings(persisted) }),
    }
  )
);
