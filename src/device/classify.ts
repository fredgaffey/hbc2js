// Moved verbatim from device.ts (device split D1); see device.ts for the overview.
import type { Frame } from "./png.ts";

// --- pure: frame classification (T3b, spec §5.1) ------------------------------
export interface ShotThresholds {
  readonly blackMeanMax: number;
  readonly uniformStddevMax: number;
  readonly darkLuminanceMax: number;
  readonly logboxDarkFractionMin: number;
  readonly logboxRedAccentMin: number;
  readonly redboxFractionMin: number;
  readonly redRMin: number;
  readonly redDelta: number;
}

export const SHOT_THRESHOLDS: ShotThresholds = Object.freeze({
  blackMeanMax: 3,
  uniformStddevMax: 2,
  darkLuminanceMax: 40,
  logboxDarkFractionMin: 0.6,
  logboxRedAccentMin: 0.02,
  redboxFractionMin: 0.5,
  redRMin: 150,
  redDelta: 60,
});

export type Verdict = "black" | "uniform" | "redbox" | "logbox" | "content";

export interface ClassifyFrameResult {
  verdict: Verdict;
  entropy: number;
}

/** Classify a decoded frame (`{width, height, pixels}`, RGBA) -> `{verdict, entropy}`. */
export function classifyFrame(frame: Frame): ClassifyFrameResult {
  const { width, height, pixels } = frame;
  const n = width * height;
  if (n === 0) return { verdict: "content", entropy: 0 };
  const t = SHOT_THRESHOLDS;
  const lum = new Float64Array(n);
  let sum = 0;
  let redCount = 0;
  let darkCount = 0;
  for (let i = 0; i < n; i++) {
    const r = pixels[i * 4] as number, g = pixels[i * 4 + 1] as number, b = pixels[i * 4 + 2] as number;
    const l = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    lum[i] = l;
    sum += l;
    if (l <= t.darkLuminanceMax) darkCount++;
    if (r >= t.redRMin && r - g >= t.redDelta && r - b >= t.redDelta) redCount++;
  }
  const mean = sum / n;
  let variance = 0;
  for (let i = 0; i < n; i++) {
    const d = (lum[i] as number) - mean;
    variance += d * d;
  }
  variance /= n;
  const stddev = Math.sqrt(variance);
  const redFraction = redCount / n;
  const darkFraction = darkCount / n;

  const hist = new Array<number>(256).fill(0);
  for (let i = 0; i < n; i++) {
    const bin = Math.max(0, Math.min(255, Math.round(lum[i] as number)));
    hist[bin] = (hist[bin] as number) + 1;
  }
  let entropyBits = 0;
  for (const c of hist) {
    if (c === 0) continue;
    const p = c / n;
    entropyBits -= p * Math.log2(p);
  }
  const entropy = entropyBits / 8; // log2(256 bins) = 8

  let verdict: Verdict;
  if (stddev <= t.uniformStddevMax) {
    verdict = mean <= t.blackMeanMax ? "black" : "uniform";
  } else if (redFraction >= t.redboxFractionMin) {
    verdict = "redbox";
  } else if (darkFraction >= t.logboxDarkFractionMin && redFraction >= t.logboxRedAccentMin) {
    verdict = "logbox";
  } else {
    verdict = "content";
  }
  return { verdict, entropy };
}
