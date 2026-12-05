// ============================================================
// LIQUIDATION MAP — colour ramps as 256-entry RGBA lookup tables
// ============================================================

export type RampName = "viridis" | "heat";

type Stop = [t: number, r: number, g: number, b: number, a: number];

// Viridis: dark violet for nothing, through blue and teal, to yellow for the
// largest levels. Perceptually even, readable for colour-blind viewers.
const VIRIDIS: Stop[] = [
  [0, 52, 0, 70, 1],
  [0.06, 68, 1, 84, 1],
  [0.18, 72, 40, 120, 1],
  [0.3, 62, 73, 137, 1],
  [0.42, 49, 104, 142, 1],
  [0.54, 38, 130, 142, 1],
  [0.66, 31, 158, 137, 1],
  [0.78, 53, 183, 121, 1],
  [0.89, 110, 206, 88, 1],
  [1, 253, 231, 37, 1],
];

// Heat: transparent over the panel, warming to orange and pale yellow.
const HEAT: Stop[] = [
  [0, 0, 0, 0, 0],
  [0.08, 70, 16, 16, 0.35],
  [0.35, 150, 36, 24, 0.7],
  [0.65, 230, 110, 30, 0.9],
  [0.85, 250, 190, 70, 1],
  [1, 255, 245, 200, 1],
];

const tables = new Map<RampName, Uint8ClampedArray>();

/** 256 RGBA entries; entry 0 is the colour of an empty cell. */
export function rampTable(name: RampName): Uint8ClampedArray {
  const cached = tables.get(name);
  if (cached) return cached;
  const stops = name === "viridis" ? VIRIDIS : HEAT;
  const table = new Uint8ClampedArray(256 * 4);
  for (let i = 0; i < 256; i++) {
    const t = i / 255;
    let k = 1;
    while (k < stops.length - 1 && stops[k][0] < t) k++;
    const [t0, r0, g0, b0, a0] = stops[k - 1];
    const [t1, r1, g1, b1, a1] = stops[k];
    const f = t1 > t0 ? Math.min(1, Math.max(0, (t - t0) / (t1 - t0))) : 0;
    table[i * 4] = r0 + (r1 - r0) * f;
    table[i * 4 + 1] = g0 + (g1 - g0) * f;
    table[i * 4 + 2] = b0 + (b1 - b0) * f;
    table[i * 4 + 3] = (a0 + (a1 - a0) * f) * 255;
  }
  tables.set(name, table);
  return table;
}

/** CSS gradient of a ramp, for the legend. */
export function rampGradient(name: RampName): string {
  const table = rampTable(name);
  const stops = [0, 64, 128, 192, 255].map((i) => {
    const a = table[i * 4 + 3] / 255;
    return `rgba(${table[i * 4]}, ${table[i * 4 + 1]}, ${table[i * 4 + 2]}, ${Math.max(a, 0.15).toFixed(2)}) ${Math.round((i / 255) * 100)}%`;
  });
  return `linear-gradient(90deg, ${stops.join(", ")})`;
}
