import type { Point } from "./world-map";

/**
 * Single-circle aiming (pure, unit-tested; the arena wires it to pointer events).
 *
 *   - Every weapon launches from ONE point: the front Archer Ranger's perch. A drag only aims when it STARTS inside that
 *     pulsing gold circle (plus a small comfortable touch margin). Both are measured in SCREEN px, so the target stays
 *     thumb-sized at every zoom level on phones and desktops alike.
 *   - Every other drag (elsewhere on your castle, the battlefield, the river, the enemy side) pans the camera with
 *     momentum and can never fire.
 *   - While aiming, a ✕ badge sits on the grab point: releasing inside it cancels. A second finger cancels at once.
 */

/** Radius of the drawn gold aim circle around the launch point, in screen px. */
export const AIM_RING_PX = 30;
/** Extra touch margin around the circle that still grabs it, in screen px. */
export const AIM_TOUCH_MARGIN_PX = 18;
/** Total grab radius around the launch point, in screen px. */
export const AIM_PERCH_RADIUS_PX = AIM_RING_PX + AIM_TOUCH_MARGIN_PX;
/** Releasing within this many screen px of the grab point (the ✕ badge) cancels the shot. */
export const AIM_CANCEL_RADIUS_PX = 30;
/** Pan momentum: exponential decay rate (1/s) and the speed (screen px/s) below which it stops. */
export const PAN_FRICTION = 5.5;
export const PAN_MIN_SPEED = 12;
/** Fling speeds are capped so a flick never teleports the camera. */
export const PAN_MAX_SPEED = 4200;

export type DragIntent = "aim" | "pan";

export type AimZoneInput = {
  /** Pointer in WORLD coordinates. */
  readonly point: Point;
  /** The single launch point (front Ranger perch), in world coordinates. */
  readonly perch: Point;
  /** Screen px per world px (canvas height / world height). */
  readonly scale: number;
};

/** True only inside the gold Ranger circle (+ touch margin). */
export function inAimZone(z: AimZoneInput): boolean {
  const s = z.scale > 0 ? z.scale : 1;
  return Math.hypot(z.point.x - z.perch.x, z.point.y - z.perch.y) * s <= AIM_PERCH_RADIUS_PX;
}

export type ArenaCamera = {
  /** World x at the left screen edge. */
  readonly cam: number;
  /** Screen px per world px. */
  readonly scale: number;
  readonly viewWidthPx: number;
};

export function screenToWorldPoint(p: Point, cam: ArenaCamera): Point {
  const s = cam.scale > 0 ? cam.scale : 1;
  return { x: p.x / s + cam.cam, y: p.y / s };
}

/** What a pointer-down at screen point p starts: "aim" only on your turn inside the Ranger launch circle. */
export function dragIntentAt(p: Point, cam: ArenaCamera, myTurn: boolean, perch: Point | null): DragIntent {
  if (!perch) return "pan";
  return pointerDownIntent(myTurn, inAimZone({ point: screenToWorldPoint(p, cam), perch, scale: cam.scale }));
}

/** A drag aims only on your turn AND when it starts in the launch circle; everything else pans. */
export function pointerDownIntent(myTurn: boolean, inZone: boolean): DragIntent {
  return myTurn && inZone ? "aim" : "pan";
}

/** True while the pointer is inside the ✕ cancel badge at the grab point (screen px). */
export function isAimCancelled(start: Point, cur: Point): boolean {
  return Math.hypot(cur.x - start.x, cur.y - start.y) < AIM_CANCEL_RADIUS_PX;
}

/** A second finger touching down anywhere while aiming cancels the aim (and the first finger's release never fires). */
export function secondPointerCancels(drag: { readonly kind: DragIntent; readonly pointerId: number } | null, pointerId: number): boolean {
  return drag !== null && drag.kind === "aim" && drag.pointerId !== pointerId;
}

/** Whether releasing an aim drag fires. */
export function releaseFires(r: { readonly myTurn: boolean; readonly moved: boolean; readonly cancelled: boolean; readonly start: Point; readonly end: Point; readonly power: number; readonly minPower: number }): boolean {
  return r.myTurn && r.moved && !r.cancelled && !isAimCancelled(r.start, r.end) && r.power >= r.minPower;
}

/** Release velocity (screen px/s) from recent pointer samples (last ~100 ms), clamped. */
export function flingVelocity(samples: readonly { readonly x: number; readonly t: number }[], windowMs = 100): number {
  const last = samples[samples.length - 1];
  if (!last) return 0;
  let first = last;
  for (let i = samples.length - 1; i >= 0; i--) {
    const s = samples[i]!;
    if (last.t - s.t > windowMs) break;
    first = s;
  }
  const dt = (last.t - first.t) / 1000;
  if (dt <= 0) return 0;
  const v = (last.x - first.x) / dt;
  return Math.max(-PAN_MAX_SPEED, Math.min(PAN_MAX_SPEED, v));
}

/** One frame of pan momentum: returns the distance to move (screen px) and the decayed velocity. */
export function stepPanMomentum(v: number, dt: number): { readonly dx: number; readonly v: number } {
  if (Math.abs(v) < PAN_MIN_SPEED || dt <= 0) return { dx: 0, v: 0 };
  const k = Math.exp(-PAN_FRICTION * dt);
  // Exact integral of v·e^(-f·t) over dt.
  const dx = (v * (1 - k)) / PAN_FRICTION;
  const next = v * k;
  return { dx, v: Math.abs(next) < PAN_MIN_SPEED ? 0 : next };
}
