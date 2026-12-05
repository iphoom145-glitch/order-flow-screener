// ICT killzones by New York clock time (daylight saving handled by Intl).
//   Asia 20:00–24:00 · London 02:00–05:00 · NY AM 07:00–10:00 · NY PM 13:30–16:00

const NY = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hour: "numeric", minute: "numeric", hourCycle: "h23" });

export type KillzoneTag = "kz-asia" | "kz-london" | "kz-ny-am" | "kz-ny-pm" | "kz-none";

export function killzoneTag(ms: number): KillzoneTag {
  const parts = NY.formatToParts(new Date(ms));
  const hour = Number(parts.find((p) => p.type === "hour")?.value ?? 0);
  const minute = Number(parts.find((p) => p.type === "minute")?.value ?? 0);
  const h = hour + minute / 60;
  if (h >= 20) return "kz-asia";
  if (h >= 2 && h < 5) return "kz-london";
  if (h >= 7 && h < 10) return "kz-ny-am";
  if (h >= 13.5 && h < 16) return "kz-ny-pm";
  return "kz-none";
}
