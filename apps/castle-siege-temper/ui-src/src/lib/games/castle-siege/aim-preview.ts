import { DT, sampleTrajectory, type ShotInput } from "./physics";
import { NO_HAZARDS, WORLD_WIDTH } from "./world-map";

/**
 * The aiming preview: a SHORT opening launch arc computed with the exact same integrator, perch, launch speed,
 * gravity (incl. Blood Moon), Heavy Storm drag and wind as simulateShot, so it shows the launch angle, curvature and
 * power honestly, while fading out long before the river so it never gives away the landing spot.
 *
 * Hazards (tornado / dragon) are ignored: the preview never reaches them.
 */

/** Preview horizon: ~0.22 s of flight at the lowest power, up to ~0.5 s at full power. */
export const PREVIEW_MIN_S = 0.22;
export const PREVIEW_MAX_S = 0.5;
/** And never longer (horizontally) than this share of the map width at full power (proportionally shorter below). */
export const PREVIEW_MAX_MAP_SHARE = 0.26;
/** Default world px between dots along the arc (the renderer passes a constant on-screen spacing instead). */
export const PREVIEW_DOT_SPACING = 24;

export type PreviewDot = {
  readonly x: number;
  readonly y: number;
  /** Fractional integrator step of this dot (for the shared muzzle blend). */
  readonly step: number;
  /** 0 at the perch, 1 at the end of the preview. */
  readonly t: number;
  /** Dot radius (nominal SCREEN px) and opacity: grow / brighten with power, taper toward the end. */
  readonly r: number;
  readonly alpha: number;
};

export function previewHorizon(power: number): { readonly maxSteps: number; readonly maxDx: number } {
  const p = Math.min(1, Math.max(0, power));
  const seconds = PREVIEW_MIN_S + (PREVIEW_MAX_S - PREVIEW_MIN_S) * p;
  return { maxSteps: Math.max(2, Math.round(seconds / DT)), maxDx: WORLD_WIDTH * PREVIEW_MAX_MAP_SHARE * Math.max(0.25, p) };
}

/** The physics input the preview integrates: the real shot minus the river hazards. */
export function previewInput(input: ShotInput): ShotInput {
  return { ...input, hazards: NO_HAZARDS };
}

export function aimPreviewDots(input: ShotInput, spacing: number = PREVIEW_DOT_SPACING): PreviewDot[] {
  const p = Math.min(1, Math.max(0, input.power));
  if (p <= 0) return [];
  const { maxSteps, maxDx } = previewHorizon(p);
  const pts = sampleTrajectory(previewInput(input), { everySteps: 1, maxSteps });
  const first = pts[0];
  if (!first) return [];
  // Total arc length within the horizon (stops at maxDx horizontally).
  const path: { x: number; y: number; step: number; s: number }[] = [{ x: first.x, y: first.y, step: 0, s: 0 }];
  let total = 0;
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1]!;
    const b = pts[i]!;
    const seg = Math.hypot(b.x - a.x, b.y - a.y);
    if (Math.abs(b.x - first.x) > maxDx) {
      // Clip the last segment exactly at maxDx.
      const span = b.x - a.x;
      const k = span === 0 ? 0 : (Math.sign(span) * maxDx - (a.x - first.x)) / span;
      const kk = Math.min(1, Math.max(0, k));
      total += seg * kk;
      path.push({ x: a.x + (b.x - a.x) * kk, y: a.y + (b.y - a.y) * kk, step: i - 1 + kk, s: total });
      break;
    }
    total += seg;
    path.push({ x: b.x, y: b.y, step: i, s: total });
  }
  if (total <= 0) return [];
  const dots: PreviewDot[] = [];
  const baseR = 2.4 + 1.6 * p;
  const baseA = 0.72 + 0.28 * p;
  const step = Math.max(4, spacing);
  let j = 1;
  for (let s = step * 0.9; s <= total; s += step) {
    while (j < path.length - 1 && path[j]!.s < s) j++;
    const a = path[j - 1]!;
    const b = path[j]!;
    const span = b.s - a.s;
    const k = span > 0 ? Math.min(1, Math.max(0, (s - a.s) / span)) : 0;
    const t = s / total;
    const taper = 1 - t;
    dots.push({
      x: a.x + (b.x - a.x) * k,
      y: a.y + (b.y - a.y) * k,
      step: a.step + (b.step - a.step) * k,
      t,
      r: baseR * (0.55 + 0.45 * taper),
      alpha: baseA * Math.pow(taper, 0.6),
    });
  }
  return dots;
}
