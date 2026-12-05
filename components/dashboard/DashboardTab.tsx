"use client";

import React, { useEffect } from "react";
import { useJournalSettings, type DashboardSubTab } from "@/lib/journal/settingsStore";
import { Segmented } from "@/components/ui/Primitives";
import JournalView from "./JournalView";

// ─── Dashboard workspace ─────────────────────────────────────────
// Its own tab next to the market workspaces, with sub-tabs; the Journal is
// the first.

const SUB_TABS: readonly { value: DashboardSubTab; label: string; title: string }[] = [
  { value: "journal", label: "Journal", title: "Plan trades on the chart, confirm and record them" },
];

export default function DashboardTab() {
  const subTab = useJournalSettings((s) => s.subTab);
  const update = useJournalSettings((s) => s.update);
  useEffect(() => {
    void useJournalSettings.persist.rehydrate();
  }, []);

  return (
    <div className="dashboard">
      <nav className="dashboard-tabs" aria-label="Dashboard">
        <Segmented value={subTab} onChange={(value) => update({ subTab: value })} options={SUB_TABS} ariaLabel="Dashboard sections" />
      </nav>
      <div className="dashboard-body">{subTab === "journal" && <JournalView />}</div>
    </div>
  );
}
