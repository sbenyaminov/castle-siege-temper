import type { WeaponId } from "./weapons";

/**
 * Client-side throttle for live aim streaming (ephemeral UI state, never persisted anywhere).
 *
 * Leading + trailing throttle: the first change goes out immediately, further changes inside the window are coalesced
 * into ONE trailing send carrying the latest posture, so a pause mid-drag still shows the final angle/power.
 * A weapon switch is sent immediately (and replaces any pending trailing frame).
 */
export const AIM_STREAM_MS = 180;

export type AimFrame = { readonly angleDeg: number; readonly power: number; readonly weapon: WeaponId };

export type AimOffer = {
  /** Frame to send right now, or null. */
  readonly send: AimFrame | null;
  /** Milliseconds until the trailing frame is due, or null if nothing is pending. */
  readonly trailingInMs: number | null;
};

export class AimStreamThrottle {
  private lastSentAt = Number.NEGATIVE_INFINITY;
  private pending: AimFrame | null = null;

  constructor(private readonly intervalMs: number = AIM_STREAM_MS) {}

  offer(frame: AimFrame, now: number, immediate = false): AimOffer {
    if (immediate || now - this.lastSentAt >= this.intervalMs) {
      this.pending = null;
      this.lastSentAt = now;
      return { send: frame, trailingInMs: null };
    }
    this.pending = frame;
    return { send: null, trailingInMs: Math.max(0, this.intervalMs - (now - this.lastSentAt)) };
  }

  /** Called when the trailing timer fires: returns the latest coalesced frame if its window has elapsed. */
  flush(now: number): AimOffer {
    if (!this.pending) return { send: null, trailingInMs: null };
    const wait = this.intervalMs - (now - this.lastSentAt);
    if (wait > 0) return { send: null, trailingInMs: wait };
    const frame = this.pending;
    this.pending = null;
    this.lastSentAt = now;
    return { send: frame, trailingInMs: null };
  }

  cancelPending(): void {
    this.pending = null;
  }
}

/** Frame-rate independent smoothing factor for exponential easing toward a target. */
export const smoothFactor = (dtSeconds: number, rate = 14): number => 1 - Math.exp(-rate * dtSeconds);

export const lerp = (from: number, to: number, k: number): number => from + (to - from) * k;
