import {
  GRAVITY,
  LIGHTNING_SPEED_BOOST,
  dragonPatrolAt,
  skyGravityMultiplier,
  NO_HAZARDS,
  SPIKES,
  WORLD_HEIGHT,
  WORLD_WIDTH,
  buildWorld,
  distanceToRect,
  inVortex,
  vortexHalfWidthAt,
  isInRiver,
  otherTeam,
  type CastlePart,
  type Point,
  type Rect,
  type TeamId,
  type CastleDef,
  type SkyWeather,
  type TurnHazards,
  type VortexHazard,
  type World,
  type WorldMapConfig,
} from "./world-map";
import { STORM_DRAG, WEAPONS, damageFor, launchSpeed, moonshotMultiplier, type DamageBreakdown, type WeaponId } from "./weapons";

/**
 * Pure, deterministic projectile simulation. Fixed timestep (DT = 1/60 s) exact Newtonian kinematics, so the same inputs
 * always produce the same outcome. The server runs it synchronously (well under 1 ms) to resolve every SHOOT; the client
 * runs the same function only to animate, then pins the final frame to the server's impact point.
 *
 * Free flight is textbook free fall: constant downward gravity (GRAVITY × weapon.gravityScale × sky multiplier) and a
 * constant mass-scaled wind push, integrated exactly (x += v·dt + ½·a·dt²), so with no wind the path is a clean
 * symmetric parabola with a single apex.
 *
 * Hazards (only one global effect at a time): a projectile entering the river tornado funnel is CAPTURED, whirled 1–2
 * wide loops up the funnel (0.55–0.85 s) and slingshot FORWARD (toward the enemy) at 0°..+5° above the horizon with a
 * 1.2–1.3× speed boost; a supercharged shot deals TORNADO_DAMAGE_MULTIPLIER× damage (see planSwirl); the patrolling River Dragon (dragonPatrolAt, driven by ShotInput.dragonClockMs) stops every shot except
 * Summon Dragon (miss "dragon_block").
 * Sky weather: Blood Moon -0.675× upward anti-gravity, Dark Moon 1.55× gravity; Heavy Storm adds air drag (heavy on arrows, minimal on boulders); Lightning Storm spawns 4–6 sky lightning bubbles (1.10× speed & stackable 2× damage).
 *
 * Aim is locked to the FORWARD hemisphere: angle is clamped to [-90, +90] and horizontal velocity is
 * direction × speed × cos(angle) with cos ≥ 0, so a shot never flies backwards behind its own castle.
 * Every weapon launches from the single front Ranger perch (CastleDef.origins); outgoing shots ignore the shooter's own castle.
 */

export const DT = 1 / 60;
/** Hard cap on flight time (12 s), so a shot always resolves. */
export const MAX_STEPS = 720;

/** Full elevation range: negative angles fire downward, ±90 straight up/down. */
export const MIN_ANGLE_DEG = -90;
export const MAX_ANGLE_DEG = 90;
/** Wind is a horizontal acceleration in px/s² (positive blows east). */
export const MAX_WIND = 90;
/**
 * Tornado whirlwind: swirl duration (fixed steps, 0.55–0.85 s) and number of loops around the funnel axis: 1 or 2 full
 * circles, or 1.5 when the shot must leave from the opposite side to where it entered.
 */
export const SWIRL_MIN_STEPS = 33;
export const SWIRL_MAX_STEPS = 51;
export const SWIRL_MIN_LOOPS = 1;
export const SWIRL_MAX_LOOPS = 2;
/** Orbit radius as a fraction of the funnel half-width at the swirl's mid height (wide, visible circles). */
export const SWIRL_RADIUS_MIN_K = 0.78;
export const SWIRL_RADIUS_MAX_K = 0.92;
/** The horizontal orbit is seen from slightly above: depth tilts the path into a visible ellipse (front = lower). */
export const SWIRL_TILT = 0.22;
/** Highest point (smallest y) of the whirl, so the circles stay on screen. */
export const SWIRL_MIN_Y = 120;
/** Fraction of the swirl spent pulling the shot from its entry offset onto the full orbit. */
export const SWIRL_PULL_IN = 0.2;
/**
 * Supercharged slingshot exit: the tornado always spits the shot FORWARD (toward the enemy castle) at a seeded
 * EJECT_MIN_UP_DEG..EJECT_MAX_UP_DEG above the horizon (never diving into the river, never rocketing into space), at
 * its entry speed × EJECT_MIN_BOOST..EJECT_MAX_BOOST, clamped to EJECT_MIN_SPEED..EJECT_MAX_SPEED (always faster than it
 * went in).
 */
export const EJECT_MIN_UP_DEG = 0;
export const EJECT_MAX_UP_DEG = 5;
export const EJECT_MIN_BOOST = 1.2;
export const EJECT_MAX_BOOST = 1.3;
export const EJECT_MIN_SPEED = 420;
export const EJECT_MAX_SPEED = 2000;
/** Legacy export (the old ±10° turn); the exit is now always 0°..+5° upward and forward. */
export const EJECT_MAX_TURN_DEG = EJECT_MAX_UP_DEG;
/** Legacy export: the tornado never flings a shot back toward its shooter. */
export const EJECT_BACK_CHANCE = 0;

/** Pure deterministic hash -> [0, 1) from a seed and quantized entry state. */
export function hash01(seed: number, x: number, y: number, vx: number, vy: number, salt: number): number {
  let h = (seed ^ Math.imul(salt + 1, 0x9e3779b1)) >>> 0;
  for (const n of [x, y, vx, vy]) {
    h = Math.imul(h ^ (Math.round(n * 16) | 0), 0x85ebca6b) >>> 0;
    h = (h ^ (h >>> 13)) >>> 0;
  }
  h = Math.imul(h ^ (h >>> 16), 0x7feb352d) >>> 0;
  h = (h ^ (h >>> 15)) >>> 0;
  return h / 4294967296;
}

export type ShotInput = {
  /** The match's seeded map (terrain + castle placement). */
  readonly map: WorldMapConfig;
  readonly team: TeamId;
  readonly weapon: WeaponId;
  /** Degrees above the horizon, toward the enemy castle. Clamped to [-90, 90]. */
  readonly angleDeg: number;
  /** 0..1 pull-back strength. Clamped. */
  readonly power: number;
  /** Horizontal wind px/s² (+ east), clamped to ±MAX_WIND. */
  readonly wind: number;
  /** Vertical wind px/s² (+ down, screen space), clamped to ±MAX_WIND_Y. Omitted = 0 (legacy horizontal-only wind). */
  readonly windY?: number;
  /** This turn's hazards (from RoomState.worldEvent). Omitted = no hazards. */
  readonly hazards?: TurnHazards;
  /** This turn's sky weather (RoomState.skyWeather). Omitted = clear. */
  readonly skyWeather?: SkyWeather;
  /** Dragon clock (ms since the match started) at launch, for the patrolling River Dragon. Omitted = 0. */
  readonly dragonClockMs?: number;
  /** Which teams' front barricades are still intact (RoomState.barricadeIntact). Omitted = both intact. */
  readonly barricades?: Readonly<Record<TeamId, boolean>>;
};

export type MissKind = "ground" | "river" | "spikes" | "offmap" | "timeout" | "dragon_block" | "barricade";

export type ShotOutcome =
  | { readonly kind: "hit"; readonly hitTeam: TeamId; readonly hitPart: CastlePart; readonly damage: DamageBreakdown }
  | { readonly kind: "miss"; readonly miss: MissKind; readonly barricadeTeam?: TeamId };

export type ShotResult = {
  readonly outcome: ShotOutcome;
  /** Convenience mirrors of outcome (null on a miss). */
  readonly hitTeam: TeamId | null;
  readonly hitPart: CastlePart | null;
  readonly damage: number;
  readonly impactX: number;
  readonly impactY: number;
  readonly durationMs: number;
  readonly steps: number;
  /** True when the river tornado captured (whirled and ejected) this shot. */
  readonly vortexCaptured: boolean;
  /** Number of distinct Lightning Storm sky bubbles pierced by this shot (each stacks 2× damage). */
  readonly lightningHits: number;
  /** Free-flight airtime in seconds (excludes tornado swirl steps). */
  readonly airSec: number;
  /** Linear prorated Moonshot damage multiplier from free-flight airtime. */
  readonly moonshotMult: number;
};

export const clampAngle = (deg: number): number => (Number.isFinite(deg) ? Math.min(Math.max(deg, MIN_ANGLE_DEG), MAX_ANGLE_DEG) : 45);
export const clampPower = (p: number): number => (Number.isFinite(p) ? Math.min(Math.max(p, 0), 1) : 0.5);
export const clampWind = (w: number): number => (Number.isFinite(w) ? Math.min(Math.max(w, -MAX_WIND), MAX_WIND) : 0);
/** Vertical wind cap (px/s²): 15 mph straight up/down. Far below the lightest gravity (Blood Moon × Fireball). */
export const MAX_WIND_Y = 60;
export const clampWindY = (w: number | undefined): number => (w !== undefined && Number.isFinite(w) ? Math.min(Math.max(w, -MAX_WIND_Y), MAX_WIND_Y) : 0);

/**
 * A deterministic tornado capture: the projectile orbits the funnel axis on a horizontal ellipse (seen edge-on, so x =
 * axisX + r·sin θ and depth = cos θ), rising from y0 to y1, then leaves with (ejectVx, ejectVy). Pure function of the
 * vortex seed and the exact entry state, so the server and every client compute the identical path.
 */
export type Swirl = {
  readonly axisX: number;
  readonly y0: number;
  readonly y1: number;
  /** Orbit radius at entry (= entry offset from the axis) and after spin-up. */
  readonly r0: number;
  readonly radius: number;
  readonly theta0: number;
  readonly loops: number;
  readonly spin: 1 | -1;
  readonly steps: number;
  readonly ejectVx: number;
  readonly ejectVy: number;
  /** Incoming heading (atan2(vy, vx), y down) and the ejection heading (forward, 0°..+5° above the horizon). */
  readonly entryAngle: number;
  readonly exitAngle: number;
  /** True when the ejection heads back toward the shooter. */
  readonly back: boolean;
};

export type SwirlPoint = { readonly x: number; readonly y: number; readonly theta: number; /** cos θ: +1 in front of the funnel, -1 behind. */ readonly depth: number };

export function planSwirl(v: VortexHazard, entry: { readonly x: number; readonly y: number; readonly vx: number; readonly vy: number }, team: TeamId): Swirl {
  const h = (salt: number): number => hash01(v.seed, entry.x, entry.y, entry.vx, entry.vy, salt);
  const steps = Math.round(SWIRL_MIN_STEPS + (SWIRL_MAX_STEPS - SWIRL_MIN_STEPS) * h(11));
  const dx = entry.x - v.x;
  const rise = 70 + 60 * h(14);
  const y0 = entry.y;
  // Rises up the funnel, but always whirls inside the visible sky band (a shot caught near the top sinks into view).
  const y1 = Math.max(SWIRL_MIN_Y, y0 - rise);
  // Wide orbit matching the funnel width around the swirl's mid height.
  const radius = Math.max(24, vortexHalfWidthAt(v, (y0 + y1) / 2) * (SWIRL_RADIUS_MIN_K + (SWIRL_RADIUS_MAX_K - SWIRL_RADIUS_MIN_K) * h(13)));
  const r0 = Math.min(radius * 1.25, Math.abs(dx));
  const speedIn = Math.hypot(entry.vx, entry.vy);
  const forward = team === "A" ? 1 : -1;
  // Supercharged exit: forward toward the enemy, a seeded 0°..+5° above the horizon (y is down, so "up" is -vy).
  const entryAngle = Math.atan2(entry.vy, entry.vx);
  const upDeg = EJECT_MIN_UP_DEG + (EJECT_MAX_UP_DEG - EJECT_MIN_UP_DEG) * h(17);
  const up = (upDeg * Math.PI) / 180;
  const exitAngle = Math.atan2(-Math.sin(up), forward * Math.cos(up));
  const boosted = speedIn * (EJECT_MIN_BOOST + (EJECT_MAX_BOOST - EJECT_MIN_BOOST) * h(15));
  // Clamped to a crisp fast range, but always faster than it went in.
  const speed = Math.max(speedIn * 1.05, Math.min(EJECT_MAX_SPEED, Math.max(EJECT_MIN_SPEED, boosted)));
  const ejectVx = Math.cos(exitAngle) * speed;
  const ejectVy = Math.sin(exitAngle) * speed;
  // Side of the funnel the shot leaves from: the side it is heading toward (forward for a vertical drop).
  const hdir = Math.abs(ejectVx) > 1e-6 ? (ejectVx > 0 ? 1 : -1) : forward;
  const entrySide = dx >= 0 ? 1 : -1;
  // 1 or 2 full circles when it leaves from the side it entered; 1.5 when it must cross to the opposite side.
  const loops = entrySide === hdir ? (h(12) < 0.5 ? 1 : 2) : 1.5;
  return {
    axisX: v.x,
    y0,
    y1,
    r0,
    radius,
    theta0: entrySide * (Math.PI / 2),
    loops,
    spin: v.spin,
    steps,
    ejectVx,
    ejectVy,
    entryAngle,
    exitAngle,
    back: hdir !== forward,
  };
}

/** Position on the swirl after k of its steps (k = 0 is the entry point, k = steps the ejection point). */
export function swirlPoint(sw: Swirl, k: number): SwirlPoint {
  const u = Math.min(1, Math.max(0, k / sw.steps));
  const ease = u * u * (3 - 2 * u);
  const theta = sw.theta0 + sw.spin * Math.PI * 2 * sw.loops * u;
  const pull = Math.min(1, u / SWIRL_PULL_IN);
  const r = sw.r0 + (sw.radius - sw.r0) * pull * pull * (3 - 2 * pull);
  const depth = Math.cos(theta);
  return { x: sw.axisX + r * Math.sin(theta), y: sw.y0 + (sw.y1 - sw.y0) * ease + SWIRL_TILT * r * depth, theta, depth };
}

type LightningHitEvent = { readonly bubbleIdx: number; readonly x: number; readonly y: number; readonly level: number };

type Body = {
  x: number;
  y: number;
  vx: number;
  vy: number;
  deflectedByVortex: boolean;
  swirl: Swirl | null;
  swirlStep: number;
  chargedMask: number;
  lightningHits: number;
  lastLightningHit: LightningHitEvent | null;
  airSteps: number;
};

/** Launch state: every weapon leaves the single front Ranger launch point (CastleDef.origins all share it). */
export function launchState(input: Pick<ShotInput, "map" | "team" | "weapon" | "angleDeg" | "power">): { x: number; y: number; vx: number; vy: number } {
  const castle = buildWorld(input.map).castles[input.team];
  const speed = launchSpeed(WEAPONS[input.weapon], clampPower(input.power));
  const rad = (clampAngle(input.angleDeg) * Math.PI) / 180;
  const o = castle.origins[input.weapon];
  // Forward hemisphere only: clampAngle keeps angle in [-90, 90], where cos(rad) >= 0.
  const forward = Math.max(0, Math.cos(rad));
  return { x: o.x, y: o.y, vx: castle.direction * speed * forward, vy: -speed * Math.sin(rad) };
}

function initialBody(input: ShotInput): Body {
  return { ...launchState(input), deflectedByVortex: false, swirl: null, swirlStep: 0, chargedMask: 0, lightningHits: 0, lastLightningHit: null, airSteps: 0 };
}

/**
 * Constant accelerations of a free-flying projectile (px/s², y down). Newtonian free fall: gravity is a constant
 * pull g = GRAVITY × weapon.gravityScale × sky multiplier (Blood Moon -0.675× anti-gravity, Dark Moon 1.55×), and wind a
 * constant horizontal push scaled by the weapon's mass. Heavy Storm adds velocity-proportional drag on top (see step).
 */
export function freeFallAccel(input: Pick<ShotInput, "weapon" | "wind" | "windY" | "skyWeather">): { readonly ax: number; readonly ay: number } {
  const w = WEAPONS[input.weapon];
  return {
    ax: clampWind(input.wind) * w.windFactor,
    ay: GRAVITY * w.gravityScale * skyGravityMultiplier(input.skyWeather) + clampWindY(input.windY) * w.windFactor,
  };
}

function step(b: Body, input: ShotInput): void {
  b.lastLightningHit = null;
  const sw = b.swirl;
  if (sw) {
    // Captured: scripted whirl around the funnel axis, then the seeded slingshot ejection.
    b.swirlStep++;
    const p = swirlPoint(sw, b.swirlStep);
    b.vx = (p.x - b.x) / DT;
    b.vy = (p.y - b.y) / DT;
    b.x = p.x;
    b.y = p.y;
    if (b.swirlStep >= sw.steps) {
      b.vx = sw.ejectVx;
      b.vy = sw.ejectVy;
      b.swirl = null;
    }
    return;
  }
  b.airSteps += 1;
  // Exact constant-acceleration kinematics over one fixed step: x += v·dt + ½·a·dt², v += a·dt. With no storm the
  // sampled points lie EXACTLY on the textbook parabola, whatever DT is.
  let { ax, ay } = freeFallAccel(input);
  if (input.skyWeather?.kind === "heavy_storm") {
    const k = STORM_DRAG[input.weapon];
    ax -= b.vx * k;
    ay -= b.vy * k;
  }
  b.x += b.vx * DT + 0.5 * ax * DT * DT;
  b.y += b.vy * DT + 0.5 * ay * DT * DT;
  b.vx += ax * DT;
  b.vy += ay * DT;
  const bubbles = input.skyWeather?.kind === "lightning_storm" ? input.skyWeather.bubbles : [];
  const bubbleLimit = Math.min(bubbles.length, 6);
  for (let idx = 0; idx < bubbleLimit; idx++) {
    const bbl = bubbles[idx]!;
    const dx = b.x - bbl.x;
    const dy = b.y - bbl.y;
    if ((b.chargedMask & (1 << idx)) === 0 && b.lightningHits < 6 && dx * dx + dy * dy <= bbl.radius * bbl.radius) {
      b.chargedMask |= 1 << idx;
      b.lightningHits += 1;
      b.vx *= LIGHTNING_SPEED_BOOST;
      b.vy *= LIGHTNING_SPEED_BOOST;
      b.lastLightningHit = { bubbleIdx: idx, x: b.x, y: b.y, level: b.lightningHits };
    }
  }
  const v = input.hazards?.vortex;
  // Captured at most once per shot; after ejection it flies freely (and can hit either castle).
  if (v && !b.deflectedByVortex && inVortex(v, b)) {
    b.deflectedByVortex = true;
    b.swirl = planSwirl(v, b, input.team);
    b.swirlStep = 0;
  }
}

/** What (if anything) the projectile collides with at point p. Only the ENEMY castle can be hit (no friendly fire). */
function zoneDistance(rect: Rect, px: number, py: number): number {
  const dx = Math.max(rect.x - px, 0, px - (rect.x + rect.w));
  const dy = Math.max(rect.y - py, 0, py - (rect.y + rect.h));
  return dx === 0 ? dy : dy === 0 ? dx : Math.sqrt(dx * dx + dy * dy);
}

function castleHit(castle: CastleDef, p: Point, reach: number, weapon: WeaponId, deflected: boolean, lightningHits: number, airSec: number): ShotOutcome | null {
  const core = castle.core;
  const px = p.x;
  const py = p.y;
  // Broad phase: nothing on this castle is within reach if the point is outside its bounds expanded by reach.
  const b = castle.bounds;
  if (px < b.x - reach || px > b.x + b.w + reach || py < b.y - reach || py > b.y + b.h + reach) return null;
  // Inside the courtyard column (between the towers, above the core floor) roof/tower SPLASH does not apply, so a shot
  // dropping cleanly between the spires reaches the core; direct contact with a roof/tower still counts.
  const inCourtyard = px >= core.x && px <= core.x + core.w && py <= core.y + core.h;
  let best: CastlePart | null = null;
  let bestD = Infinity;
  let d = zoneDistance(core, px, py);
  if (d <= reach) {
    bestD = d;
    best = "core";
  }
  d = zoneDistance(castle.frontRoof, px, py);
  if (d <= reach && d < bestD && !(inCourtyard && d > 0)) {
    bestD = d;
    best = "roof";
  }
  d = zoneDistance(castle.backRoof, px, py);
  if (d <= reach && d < bestD && !(inCourtyard && d > 0)) {
    bestD = d;
    best = "roof";
  }
  d = zoneDistance(castle.frontTower, px, py);
  if (d <= reach && d < bestD && !(inCourtyard && d > 0)) {
    bestD = d;
    best = "tower";
  }
  d = zoneDistance(castle.backTower, px, py);
  if (d <= reach && d < bestD && !(inCourtyard && d > 0)) best = "tower";
  return best ? hit(castle.team, best, weapon, deflected, lightningHits, airSec) : null;
}

/**
 * What (if anything) the projectile collides with at point p. Normally only the ENEMY castle can be hit (no friendly
 * fire; outgoing shots ignore the shooter's own castle, so Back Tower Catapults clear their own Front Tower). Once the
 * River Vortex has deflected the shot, BOTH castles are checked, so a ricochet can damage the shooter's own castle.
 */
function collide(p: Point, input: ShotInput, world: World, deflected: boolean, stepIdx: number, lightningHits: number, airSec: number): ShotOutcome | null {
  const w = WEAPONS[input.weapon];
  const enemy = world.castles[otherTeam(input.team)];
  const reach = w.radius + w.splashRadius;
  const enemyHit = castleHit(enemy, p, reach, input.weapon, deflected, lightningHits, airSec);
  if (enemyHit) return enemyHit;
  if (deflected) {
    const ownHit = castleHit(world.castles[input.team], p, reach, input.weapon, deflected, lightningHits, airSec);
    if (ownHit) return ownHit;
  }
  // Intact front barricades stop the shot for 0 castle damage. The shooter's own barricade only matters after a vortex ricochet.
  const intact = (t: TeamId): boolean => input.barricades?.[t] ?? true;
  if (intact(enemy.team) && distanceToRect(enemy.barricade, p) <= w.radius) return { kind: "miss", miss: "barricade", barricadeTeam: enemy.team };
  if (deflected && intact(input.team) && distanceToRect(world.castles[input.team].barricade, p) <= w.radius) {
    return { kind: "miss", miss: "barricade", barricadeTeam: input.team };
  }
  const dragon = input.hazards?.dragon;
  if (dragon && input.weapon !== "dragon_strike") {
    const d = dragonPatrolAt(dragon, (input.dragonClockMs ?? 0) + stepIdx * DT * 1000);
    if (Math.hypot(p.x - d.x, p.y - d.y) <= dragon.radius + w.radius) return { kind: "miss", miss: "dragon_block" };
  }
  if (p.x < 0 || p.x > WORLD_WIDTH || p.y > WORLD_HEIGHT) return { kind: "miss", miss: "offmap" };
  if (isInRiver(p)) return { kind: "miss", miss: "river" };
  for (const s of SPIKES) if (distanceToRect(s, p) <= w.radius) return { kind: "miss", miss: "spikes" };
  if (p.y >= world.getTerrainY(p.x)) return { kind: "miss", miss: "ground" };
  return null;
}

function hit(team: TeamId, part: CastlePart, weapon: WeaponId, tornado: boolean, lightningHits: number, airSec: number): ShotOutcome {
  return { kind: "hit", hitTeam: team, hitPart: part, damage: damageFor(weapon, part, { proc: "none", tornado, lightningHits, airSec }) };
}

function toResult(outcome: ShotOutcome, b: Body, steps: number, captured: boolean): ShotResult {
  const isHit = outcome.kind === "hit";
  const airSec = b.airSteps * DT;
  return {
    outcome,
    hitTeam: isHit ? outcome.hitTeam : null,
    hitPart: isHit ? outcome.hitPart : null,
    damage: isHit ? outcome.damage.total : 0,
    impactX: Math.round(b.x * 100) / 100,
    impactY: Math.round(b.y * 100) / 100,
    durationMs: Math.round(steps * DT * 1000),
    steps,
    vortexCaptured: captured,
    lightningHits: b.lightningHits,
    airSec,
    moonshotMult: moonshotMultiplier(airSec),
  };
}

/** THE authoritative shot resolver. */
export function simulateShot(input: ShotInput): ShotResult {
  const world = buildWorld(input.map);
  const b = initialBody(input);
  for (let i = 1; i <= MAX_STEPS; i++) {
    step(b, input);
    // Nothing collides while the tornado holds the shot.
    if (b.swirl) continue;
    const outcome = collide(b, input, world, b.deflectedByVortex, i, b.lightningHits, b.airSteps * DT);
    if (outcome) return toResult(outcome, b, i, b.deflectedByVortex);
  }
  return toResult({ kind: "miss", miss: "timeout" }, b, MAX_STEPS, b.deflectedByVortex);
}

/** swirl is set on frames where the tornado holds the shot (depth = cos θ: > 0 in front of the funnel, < 0 behind). */
export type TrajectoryPoint = {
  readonly x: number;
  readonly y: number;
  readonly tMs: number;
  readonly swirl?: { readonly depth: number; readonly theta: number; readonly axisX: number };
  readonly lightningLevel?: number;
  readonly lightningHit?: { readonly bubbleIdx: number; readonly x: number; readonly y: number; readonly level: number };
  readonly airSec?: number;
};

/**
 * Sampled flight path for the client (aim preview and shot animation). Uses the exact same integrator as
 * simulateShot and stops at the same impact step. everySteps = 1 gives every 1/60 s frame.
 */
export function sampleTrajectory(input: ShotInput, opts: { everySteps?: number; maxSteps?: number } = {}): TrajectoryPoint[] {
  const every = Math.max(1, Math.floor(opts.everySteps ?? 3));
  const limit = Math.min(MAX_STEPS, Math.max(1, Math.floor(opts.maxSteps ?? MAX_STEPS)));
  const world = buildWorld(input.map);
  const b = initialBody(input);
  const pts: TrajectoryPoint[] = [{ x: b.x, y: b.y, tMs: 0, airSec: 0 }];
  for (let i = 1; i <= limit; i++) {
    step(b, input);
    const sw = b.swirl;
    const airSec = b.airSteps * DT;
    const done = sw ? false : collide(b, input, world, b.deflectedByVortex, i, b.lightningHits, airSec) !== null;
    if (done || i % every === 0 || b.lastLightningHit !== null) {
      const tMs = Math.round(i * DT * 1000);
      const extraFields = {
        airSec,
        ...(b.lightningHits > 0 ? { lightningLevel: b.lightningHits } : {}),
        ...(b.lastLightningHit ? { lightningHit: b.lastLightningHit } : {}),
      };
      if (sw) {
        const p = swirlPoint(sw, b.swirlStep);
        pts.push({ x: b.x, y: b.y, tMs, swirl: { depth: p.depth, theta: p.theta, axisX: sw.axisX }, ...extraFields });
      } else pts.push({ x: b.x, y: b.y, tMs, ...extraFields });
    }
    if (done) break;
  }
  return pts;
}

export { NO_HAZARDS };

/**
 * Search for a hitting aim (tests, bots, tuning, and the map-reachability invariant). Scans the full 1°/1% input grid
 * across the whole [-90, 90] range, trying mid-range angles first because they hit most often. Returns null when no aim
 * in the grid hits. No early-exit assumptions: hazards and downward angles make flight non-monotonic in power.
 */
export function findHittingAim(
  map: WorldMapConfig,
  team: TeamId,
  weapon: WeaponId,
  /** Horizontal wind (px/s²) or the full 2D wind vector { x, y }. */
  wind: number | { readonly x: number; readonly y: number },
  part?: CastlePart,
  hazards?: TurnHazards,
  skyWeather?: SkyWeather,
  barricades?: Readonly<Record<TeamId, boolean>>,
): { angleDeg: number; power: number } | null {
  const windX = typeof wind === "number" ? wind : wind.x;
  const windY = typeof wind === "number" ? 0 : wind.y;
  const angles: number[] = [];
  for (let d = 0; d <= 135; d++) for (const a of d === 0 ? [45] : [45 - d, 45 + d]) if (a >= MIN_ANGLE_DEG && a <= MAX_ANGLE_DEG) angles.push(a);
  for (const a of angles) {
    for (let p = 0; p <= 100; p += 1) {
      const r = simulateShot({ map, team, weapon, angleDeg: a, power: p / 100, wind: windX, windY, ...(hazards ? { hazards } : {}), ...(skyWeather ? { skyWeather } : {}), ...(barricades ? { barricades } : {}) });
      if (r.hitTeam === otherTeam(team) && (!part || r.hitPart === part)) return { angleDeg: a, power: p / 100 };
    }
  }
  return null;
}
