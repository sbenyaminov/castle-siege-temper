import { Rng } from "./clock";
import { GAME_PACING, showcaseRunMs } from "./pacing";

/**
 * Canonical Castle Siege world. Shared 1:1 by the authoritative server (Cloudflare GameRoom Durable Object) and the
 * client canvas renderer, so a shot's collision math and what players see always agree.
 *
 * Every match gets a seeded WorldMapConfig: each castle's hill elevation is rolled INDEPENDENTLY (±PLATEAU_VARIATION),
 * so one castle can be perched much higher than the other, plus castle spacing and uneven per-side mid-valley ridges.
 * The config lives in the room state; buildWorld(config) derives terrain, castle hitboxes and rooftop firing origins
 * from it, so hitboxes always match the rendered castles exactly.
 *
 * The single active global effect (river tornado / River Dragon in RoomState.worldEvent, or Blood Moon / Dark Moon /
 * Heavy Storm in RoomState.skyWeather; never two at once) lives in the room state so every client renders
 * exactly what the server simulated.
 *
 * Coordinates: x grows east (right), y grows DOWN (canvas convention). Units are world pixels.
 * Pure data + pure functions only: no DOM, no Node, no wall clock, no unseeded randomness.
 */

export const WORLD_WIDTH = 2800;
export const WORLD_HEIGHT = 580;
/** Downward acceleration in px/s² before each weapon's gravityScale. */
export const GRAVITY = 600;

export type TeamId = "A" | "B";
export const TEAMS: readonly TeamId[] = ["A", "B"] as const;
export const otherTeam = (t: TeamId): TeamId => (t === "A" ? "B" : "A");

export type Rect = { readonly x: number; readonly y: number; readonly w: number; readonly h: number };
export type Point = { readonly x: number; readonly y: number };

export function rectContains(r: Rect, p: Point): boolean {
  return p.x >= r.x && p.x <= r.x + r.w && p.y >= r.y && p.y <= r.y + r.h;
}

/** Distance from a point to the nearest edge of a rect (0 when inside). */
export function distanceToRect(r: Rect, p: Point): number {
  const dx = Math.max(r.x - p.x, 0, p.x - (r.x + r.w));
  const dy = Math.max(r.y - p.y, 0, p.y - (r.y + r.h));
  return Math.hypot(dx, dy);
}

// ── Fixed features ───────────────────────────────────────────────────────────────────────────────────────────────

/** The wide valley river between the two hills (fixed every match). 340 px wide, centred on the map. */
export const RIVER_WIDTH = 340;
export const RIVER = { x0: WORLD_WIDTH / 2 - RIVER_WIDTH / 2, x1: WORLD_WIDTH / 2 + RIVER_WIDTH / 2, surfaceY: 506, bedY: 560 } as const;
export const BANK_Y = 492;

/** Sharpened wooden stakes along both banks. Shots that land in them are a miss (they splinter, no damage). */
export const SPIKES: readonly Rect[] = [
  { x: RIVER.x0 - 60, y: BANK_Y - 22, w: 60, h: 40 },
  { x: RIVER.x1, y: BANK_Y - 22, w: 60, h: 40 },
];

export function isInRiver(p: Point): boolean {
  return p.x >= RIVER.x0 && p.x <= RIVER.x1 && p.y >= RIVER.surfaceY;
}

// ── Per-match variation ──────────────────────────────────────────────────────────────────────────────────────────

export const BASE_PLATEAU_Y = 370;
/** Each team's hill elevation is rolled independently: BASE_PLATEAU_Y ± PLATEAU_VARIATION (smaller y = higher hill). */
export const PLATEAU_VARIATION = 100;
/** Distance of each keep's outer wall from its map edge (guarantees >=100px margin behind castles, ~15% over classic). */
export const BASE_CASTLE_INSET = 138;
export const SPACING_VARIATION = 38;
/** Seeded unevenness of each side's mid-valley ridge (px, added to the knoll height). */
export const RIDGE_VARIATION = 80;

export type SideConfig = {
  /** Hilltop (castle base) y. BASE_PLATEAU_Y ± PLATEAU_VARIATION. */
  readonly plateauY: number;
  /** Keep's outer wall distance from its own map edge. BASE_CASTLE_INSET ± SPACING_VARIATION. */
  readonly inset: number;
  /** Mid-valley ridge offset. ±RIDGE_VARIATION. */
  readonly ridge: number;
};

export type WorldMapConfig = { readonly seed: number; readonly A: SideConfig; readonly B: SideConfig };

/** THE per-match map: everything derives from one uint32 seed. */
export function mapFromSeed(seed: number): WorldMapConfig {
  const rng = new Rng(seed);
  const side = (): SideConfig => ({
    plateauY: BASE_PLATEAU_Y + rng.int(-PLATEAU_VARIATION, PLATEAU_VARIATION),
    inset: BASE_CASTLE_INSET + rng.int(-SPACING_VARIATION, SPACING_VARIATION),
    ridge: rng.int(-RIDGE_VARIATION, RIDGE_VARIATION),
  });
  const A = side();
  const B = side();
  return { seed: seed >>> 0, A, B };
}

/** The classic symmetric map (no variation). Handy for previews and docs. */
export const DEFAULT_MAP: WorldMapConfig = {
  seed: 0,
  A: { plateauY: BASE_PLATEAU_Y, inset: BASE_CASTLE_INSET, ridge: 0 },
  B: { plateauY: BASE_PLATEAU_Y, inset: BASE_CASTLE_INSET, ridge: 0 },
};

export function isValidMapConfig(c: WorldMapConfig): boolean {
  return (["A", "B"] as const).every((t) => {
    const s = c[t];
    return (
      Number.isInteger(s.plateauY) &&
      Number.isInteger(s.inset) &&
      Number.isInteger(s.ridge) &&
      Math.abs(s.plateauY - BASE_PLATEAU_Y) <= PLATEAU_VARIATION &&
      Math.abs(s.inset - BASE_CASTLE_INSET) <= SPACING_VARIATION &&
      Math.abs(s.ridge) <= RIDGE_VARIATION
    );
  });
}

// ── Grand Twin-Tower Castles ─────────────────────────────────────────────────────────────────────────────────────

/**
 * Twin-Tower Castle hit zones:
 *  - tower: the tall front / back stone towers (0.60× glancing hit)
 *  - roof:  the tower rooftop battlements / spires (1.0× standard hit)
 *  - core:  the lower center keep + portcullis courtyard between the towers (2.0× / INSTANT KO)
 */
export type CastlePart = "tower" | "roof" | "core";
export type DamageStage = "intact" | "cracked" | "smoking" | "burning" | "rubble";

export const CASTLE_MAX_HP = 300;
export const PART_MULTIPLIER: Readonly<Record<CastlePart, number>> = { tower: 0.60, roof: 1.0, core: 2.0 };

/** Each tower (including its roof) width. */
export const TOWER_W = 72;
/** Tower stone body height (plateau up to the roof base). */
export const TOWER_H = 170;
/** Tower roof / battlement height above the tower body. */
export const ROOF_H = 40;
/** Center keep width (between the two towers). */
export const CORE_W = 100;
/** Center keep height (lower than the towers, so the front tower shields it). */
export const CORE_H = 104;
/** Full footprint of the twin-tower castle: back tower + center keep + front tower. */
export const CASTLE_W = TOWER_W * 2 + CORE_W;
/** Legacy alias: footprint width (used for the plateau length). */
export const KEEP_W = CASTLE_W;
/** Front barricade size (px): a low wooden block, so high-arcing shots clear it. */
export const BARRICADE_W = 22;
export const BARRICADE_H = 44;
/** Height of a perch firing origin above the structure it stands on. */
export const ROOFTOP_CLEARANCE = 12;
/** Universal launch point (Front Archer Ranger perch): px toward the enemy from the front tower's center line. */
export const LAUNCH_FORWARD_PX = 10;
/** Universal launch point: px below the front tower's top (the ballista deck behind the battlements). */
export const LAUNCH_BELOW_TOWER_TOP = 14;
/** Height of the Summon Dragon's mouth above the center keep roof. */
export const DRAGON_MOUTH_HEIGHT = 64;
/** Flat ground between the castle's inner wall and the start of the hillside. */
const PLATEAU_MARGIN = 70;
/** Base height of the mid-slope knoll (ridge) on each hillside. */
const BASE_KNOLL = 18;

export type WeaponOriginId = "ballista_arrow" | "catapult_boulder" | "arcane_fireball" | "dragon_strike";

export type CastleDef = {
  readonly team: TeamId;
  /** Tall outer stone tower closest to the valley (0.75× glancing hit). */
  readonly frontTower: Rect;
  /** Tall rear stone tower (0.75× glancing hit). */
  readonly backTower: Rect;
  /** Front tower rooftop battlements / spire (1.0× standard hit). */
  readonly frontRoof: Rect;
  /** Back tower rooftop battlements / spire (1.0× standard hit). */
  readonly backRoof: Rect;
  /** Lower center keep + portcullis courtyard between the two towers (2.0× CORE CRIT). */
  readonly core: Rect;
  /** Per-weapon firing origins, each cleanly outside this castle's own hitboxes. */
  readonly origins: Readonly<Record<WeaponOriginId, Point>>;
  /** Default firing platform (the front tower perch, Ballista). Kept for camera/UI compatibility. */
  readonly origin: Point;
  /** 1-hit breakable wooden barricade on the ground directly in front of the Front Tower's valley-facing edge. */
  readonly barricade: Rect;
  /** Bounding box of the whole castle footprint (left edge to right edge, roof top to plateau). */
  readonly bounds: Rect;
  /** +1 shoots east, -1 shoots west. */
  readonly direction: 1 | -1;
};

/** Every hitbox rect of a castle with its zone. */
export function castleZones(c: CastleDef): readonly { readonly part: CastlePart; readonly rect: Rect }[] {
  return [
    { part: "roof", rect: c.frontRoof },
    { part: "roof", rect: c.backRoof },
    { part: "core", rect: c.core },
    { part: "tower", rect: c.frontTower },
    { part: "tower", rect: c.backTower },
  ];
}

function castleFor(team: TeamId, side: SideConfig): CastleDef {
  const p = side.plateauY;
  // Outer (map-edge side) x of the castle footprint.
  const outerX = team === "A" ? side.inset : WORLD_WIDTH - side.inset - CASTLE_W;
  // Team A faces east: back tower is on the left (outer), front tower on the right (valley side). Team B mirrored.
  const backX = team === "A" ? outerX : outerX + CORE_W + TOWER_W;
  const coreX = outerX + TOWER_W;
  const frontX = team === "A" ? outerX + TOWER_W + CORE_W : outerX;
  const towerTop = p - TOWER_H;
  const roofTop = towerTop - ROOF_H;
  const backRoof: Rect = { x: backX, y: roofTop, w: TOWER_W, h: ROOF_H };
  const frontRoof: Rect = { x: frontX, y: roofTop, w: TOWER_W, h: ROOF_H };
  const backTower: Rect = { x: backX, y: towerTop, w: TOWER_W, h: TOWER_H };
  const frontTower: Rect = { x: frontX, y: towerTop, w: TOWER_W, h: TOWER_H };
  const core: Rect = { x: coreX, y: p - CORE_H, w: CORE_W, h: CORE_H };
  // ONE universal launch point for every weapon: the Front Archer Ranger's perch on the front tower battlement, exactly
  // where the ballista bolt is drawn, so every shot visibly leaves from the same pulsing aim circle.
  const launch: Point = { x: frontX + TOWER_W / 2 + (team === "A" ? 1 : -1) * LAUNCH_FORWARD_PX, y: towerTop + LAUNCH_BELOW_TOWER_TOP };
  const origins = {
    ballista_arrow: launch,
    catapult_boulder: launch,
    arcane_fireball: launch,
    dragon_strike: launch,
  } as const;
  return {
    team,
    frontTower,
    backTower,
    frontRoof,
    backRoof,
    core,
    origins,
    origin: origins.ballista_arrow,
    barricade:
      team === "A"
        ? { x: frontX + TOWER_W, y: p - BARRICADE_H, w: BARRICADE_W, h: BARRICADE_H }
        : { x: frontX - BARRICADE_W, y: p - BARRICADE_H, w: BARRICADE_W, h: BARRICADE_H },
    bounds: { x: outerX, y: roofTop, w: CASTLE_W, h: p - roofTop },
    direction: team === "A" ? 1 : -1,
  };
}

/** Progressive damage art: intact > 75% HP, cracked 51–75%, smoking 26–50%, burning 1–25%, rubble at 0. */
export function damageStage(hp: number, maxHp: number = CASTLE_MAX_HP): DamageStage {
  if (hp <= 0) return "rubble";
  const pct = (hp / maxHp) * 100;
  if (pct > 75) return "intact";
  if (pct > 50) return "cracked";
  if (pct > 25) return "smoking";
  return "burning";
}

// ── Built world ──────────────────────────────────────────────────────────────────────────────────────────────────

export type World = {
  readonly config: WorldMapConfig;
  readonly castles: Readonly<Record<TeamId, CastleDef>>;
  /** Ground height (y of the grass surface). Off-map x is clamped to the nearest edge. */
  readonly getTerrainY: (x: number) => number;
};

const smoothstep = (t: number): number => t * t * (3 - 2 * t);

/** Hill profile measured from a team's own map edge (d = 0 at the edge, RIVER.x0 at its riverbank). */
function hillY(d: number, side: SideConfig, seed: number, isB: boolean): number {
  const plateauEnd = side.inset + CASTLE_W + PLATEAU_MARGIN;
  if (d <= plateauEnd) return side.plateauY;
  if (d < RIVER.x0) {
    // Grassy hillside rolling down from the plateau to the riverbank, with seeded uneven ridge + foothill wave.
    const t = (d - plateauEnd) / (RIVER.x0 - plateauEnd);
    const knoll1 = Math.sin(t * Math.PI) * (BASE_KNOLL + side.ridge);
    const h = ((seed >>> 0) ^ (isB ? 0x9e3779b9 : 0x85ebca6b)) >>> 0;
    const waveAmp = 14 + (h % 29);
    const wavePhase = (((h >>> 8) & 0xff) / 255) * Math.PI * 2;
    const knoll2 = Math.sin(t * Math.PI * 2 + wavePhase) * waveAmp * Math.sin(t * Math.PI);
    const raw = side.plateauY + (BANK_Y - side.plateauY) * smoothstep(t) - knoll1 - knoll2;
    const hiCap = Math.min(side.plateauY, BANK_Y) - 65;
    const loCap = BANK_Y + 6;
    return Math.min(loCap, Math.max(hiCap, raw));
  }
  return RIVER.bedY;
}

const worldCache = new Map<string, World>();

/** Derives the full world (terrain + exact castle hitboxes + origins) from a map config. Memoized. */
export function buildWorld(config: WorldMapConfig): World {
  const key =
    config.seed + ":" + config.A.plateauY + ":" + config.A.inset + ":" + config.A.ridge + ":" + config.B.plateauY + ":" + config.B.inset + ":" + config.B.ridge;
  const hit = worldCache.get(key);
  if (hit) return hit;
  const world: World = {
    config,
    castles: { A: castleFor("A", config.A), B: castleFor("B", config.B) },
    getTerrainY: (x: number) => {
      const cx = Math.min(Math.max(x, 0), WORLD_WIDTH);
      return cx <= WORLD_WIDTH / 2 ? hillY(cx, config.A, config.seed, false) : hillY(WORLD_WIDTH - cx, config.B, config.seed, true);
    },
  };
  if (worldCache.size > 256) worldCache.clear();
  worldCache.set(key, world);
  return world;
}

// ── Per-turn wind + hazards ──────────────────────────────────────────────────────────────────────────────────────

/**
 * Wind: ONE constant 2D wind vector for the whole match, rolled from the map seed: a random direction (any angle in
 * [0, 2π), screen space, y down) at a random whole 1–15 mph. Physics uses px/s² (WIND_ACCEL_PER_MPH per mph, before
 * each weapon's mass-based windFactor), so 15 mph shoves a light Ballista Arrow noticeably and barely nudges a heavy
 * Catapult Boulder. The vertical part tops out at 60 px/s² (≈ 18% of the lightest gravity), so it bends arcs but never
 * overcomes gravity. Components are rounded to 1/1000 px/s² so every JS engine replays the identical numbers.
 */
export const MIN_WIND_MPH = 1;
export const MAX_WIND_MPH = 15;
export const WIND_ACCEL_PER_MPH = 4;
export const MAX_TURN_WIND = MAX_WIND_MPH * WIND_ACCEL_PER_MPH;
/** Wind acceleration (px/s²): + x blows east, + y blows down (screen space). */
export type WindVector = { readonly x: number; readonly y: number };
export const NO_WIND: WindVector = { x: 0, y: 0 };
/** The match's wind: whole mph (1–15) and direction angle (radians, screen space: 0 = east, π/2 = straight down). */
export function windSpecForMatch(seed: number): { readonly mph: number; readonly angleRad: number } {
  const rng = new Rng((seed ^ 0x5bd1e995) >>> 0);
  rng.next();
  const angleRad = rng.next() * Math.PI * 2;
  return { mph: rng.int(MIN_WIND_MPH, MAX_WIND_MPH), angleRad };
}
const round3 = (n: number): number => Math.round(n * 1000) / 1000 + 0;
/** The match's constant wind acceleration vector (px/s²). */
export function windVectorForMatch(seed: number): WindVector {
  const { mph, angleRad } = windSpecForMatch(seed);
  const a = mph * WIND_ACCEL_PER_MPH;
  return { x: round3(Math.cos(angleRad) * a), y: round3(Math.sin(angleRad) * a) };
}
/** The match's wind speed in whole mph. */
export const windMphForMatch = (seed: number): number => windSpecForMatch(seed).mph;
/** Legacy: horizontal component only. */
export const windForMatch = (seed: number): number => windVectorForMatch(seed).x;
/** px/s² vector -> whole mph for display (a legacy scalar wind passes y = 0). */
export const windToMph = (x: number, y = 0): number => Math.round(Math.hypot(x, y) / WIND_ACCEL_PER_MPH);
/** Screen-space direction of a wind vector in degrees (0 = east / right, 90 = down), for rotating the HUD arrow. */
export const windAngleDeg = (x: number, y = 0): number => (Math.atan2(y, x) * 180) / Math.PI;

/**
 * River magical tornado/vortex: a tall sky-reaching funnel (topY = 0) over the river. Inside it a projectile is lifted
 * near the core and swirled tangentially depending on where it enters and the funnel's spin.
 */
export type VortexHazard = {
  readonly x: number;
  /** Top of the funnel: always -40 (towering past the top edge of the viewport). Only a true high mortar arc clears it. */
  readonly topY: number;
  readonly bottomY: number;
  /** Half-width of the column (px). */
  readonly radius: number;
  /** Upward acceleration (px/s², applied against gravity), strongest near the core. */
  readonly liftAccel: number;
  /** Swirl strength (px/s²). */
  readonly pushAccel: number;
  /** Spin direction: +1 or -1. */
  readonly spin: 1 | -1;
  /** Seed for the deterministic slingshot redirect angle on entry. */
  readonly seed: number;
};

/** Sky-dancing dragon blocker: a circle in mid-sky that blocks every non-Summon-Dragon shot. */
export type DragonBlocker = {
  /** Patrol center (always the river center) and base height. */
  readonly x: number;
  readonly y: number;
  readonly radius: number;
  /** Patrol sway (optional: dragons from older snapshots hover in place). See dragonPatrolAt. */
  readonly ampX?: number;
  readonly ampY?: number;
  readonly freqX?: number;
  readonly freqY?: number;
  readonly phaseX?: number;
  readonly phaseY?: number;
};

export type TurnHazards = { readonly vortex: VortexHazard | null; readonly dragon: DragonBlocker | null };

export const NO_HAZARDS: TurnHazards = { vortex: null, dragon: null };

/** Exact center X of the river (every center hazard is anchored here). */
export const RIVER_CENTER_X = (RIVER.x0 + RIVER.x1) / 2;
/** Funnel half-width factors: narrow-ish base on the water, flaring wide toward the sky. */
export const FUNNEL_BASE_K = 0.7;
export const FUNNEL_TOP_K = 1.55;

/**
 * Funnel half-width at height y. Shared by the physics capture test (inVortex) and the renderer, so what you see is
 * exactly what captures a shot.
 */
export function funnelHalfWidth(radius: number, topY: number, bottomY: number, y: number): number {
  const span = Math.max(1, bottomY - topY);
  const up = 1 - Math.min(1, Math.max(0, (y - topY) / span));
  return radius * (FUNNEL_BASE_K + (FUNNEL_TOP_K - FUNNEL_BASE_K) * up);
}

export function vortexHalfWidthAt(v: VortexHazard, y: number): number {
  return funnelHalfWidth(v.radius, v.topY, v.bottomY, y);
}

export function inVortex(v: VortexHazard, p: Point): boolean {
  return p.y >= v.topY && p.y <= v.bottomY && Math.abs(p.x - v.x) <= vortexHalfWidthAt(v, p.y);
}

// ── Full rounds ──────────────────────────────────────────────────────────────────────────────────────────────────

/** 1 full round = 2 shots (both teams shoot once). Timed effects last whole rounds so both teams face them equally. */
export const TURNS_PER_ROUND = 2;
export const MIN_EVENT_ROUNDS = 2;
/** Duration cap: timed effects last at most 3 full rounds (6 turns). */
export const MAX_EVENT_ROUNDS = 3;
/** Full round number (1-based) that a turn belongs to. */
export const roundOfTurn = (turnNumber: number): number => Math.ceil(turnNumber / TURNS_PER_ROUND);
/** Random 2–3 full rounds, expressed in turns (4 or 6). */
export function rollEventTurns(rng: Rng): number {
  return rng.int(MIN_EVENT_ROUNDS, MAX_EVENT_ROUNDS) * TURNS_PER_ROUND;
}
export const MAX_EVENT_TURNS = MAX_EVENT_ROUNDS * TURNS_PER_ROUND;
/** Older snapshots may still hold up to 8 turns (the old 4-round cap); advanceWeather clamps them down to MAX_EVENT_TURNS. */
export const LEGACY_MAX_EVENT_TURNS = 8;
/** After a tornado ends, no new tornado for 2 full rounds. */
export const TORNADO_COOLDOWN_TURNS = 2 * TURNS_PER_ROUND;
/** After any global effect ends, the sky stays clear for 1 full round (and the same effect never comes straight back). */
export const SKY_COOLDOWN_TURNS = TURNS_PER_ROUND;

/**
 * Center hazards, stored in RoomState.worldEvent (one of the five global effects, see activeGlobalEffect):
 *  - none
 *  - tornado: lasts a random 2–3 full rounds, then cools down for TORNADO_COOLDOWN_TURNS
 *  - dragon: patrols the river for a random 2–3 full rounds, or until someone hits him (he retaliates and leaves)
 */
export type WorldEvent =
  | { readonly kind: "none" }
  | { readonly kind: "tornado"; readonly turnsLeft: number; readonly vortex: VortexHazard }
  | { readonly kind: "dragon"; readonly turnsLeft: number; readonly dragon: DragonBlocker };

export const NO_WORLD_EVENT: WorldEvent = { kind: "none" };

export function makeVortex(rng: Rng): VortexHazard {
  const spin: 1 | -1 = rng.next() < 0.5 ? -1 : 1;
  // Legacy x-jitter draw, kept (and ignored) so the seeded hazard sequence stays stable.
  rng.int(-90, 90);
  return {
    // Squarely on the river center.
    x: RIVER_CENTER_X,
    topY: VORTEX_TOP_Y,
    bottomY: RIVER.surfaceY,
    // Wide, imposing funnel: half-width ~75-90 px on the water, ~170-200 px up in the sky.
    radius: rng.int(VORTEX_MIN_RADIUS, VORTEX_MAX_RADIUS),
    liftAccel: rng.int(700, 1200),
    pushAccel: rng.int(260, 520),
    spin,
    seed: rng.int(0, 0x7fffffff),
  };
}

export const VORTEX_MIN_RADIUS = 110;
export const VORTEX_MAX_RADIUS = 130;

/** Funnel top, above the viewport top (y = 0). */
export const VORTEX_TOP_Y = -40;

/** River Dragon patrol box: horizontal / vertical sway amplitudes (px) and the band its base height stays in. */
export const DRAGON_AMP_X_MIN = 65;
export const DRAGON_AMP_X_MAX = 95;
export const DRAGON_AMP_Y_MIN = 90;
export const DRAGON_AMP_Y_MAX = 125;
export const DRAGON_BASE_Y_MIN = 165;
export const DRAGON_BASE_Y_MAX = 225;

export function makeDragonBlocker(rng: Rng): DragonBlocker {
  // Legacy x-jitter draw, kept (and ignored) so the seeded hazard sequence stays stable.
  rng.int(-260, 260);
  const rawY = rng.int(150, 300);
  const radius = rng.int(42, 64);
  return {
    // Patrol is centered squarely over the river.
    x: RIVER_CENTER_X,
    y: Math.min(DRAGON_BASE_Y_MAX, Math.max(DRAGON_BASE_Y_MIN, rawY - 30)),
    radius,
    ampX: rng.int(DRAGON_AMP_X_MIN, DRAGON_AMP_X_MAX),
    ampY: rng.int(DRAGON_AMP_Y_MIN, DRAGON_AMP_Y_MAX),
    // Angular speeds (rad/s): a slow side-to-side sweep (~5–7 s) with a quicker bob (~3–4 s), so timing matters.
    freqX: 0.9 + rng.next() * 0.35,
    freqY: 1.6 + rng.next() * 0.5,
    phaseX: rng.next() * Math.PI * 2,
    phaseY: rng.next() * Math.PI * 2,
  };
}

/**
 * Where the patrolling River Dragon is at a given dragon-clock time (ms since the match started). Pure and
 * deterministic: the server, the AI and every client evaluate the same function, so a shot replays against the exact
 * same moving dragon. Legacy dragons without patrol data stay put.
 */
export function dragonPatrolAt(d: DragonBlocker, clockMs: number): Point {
  const t = (Number.isFinite(clockMs) ? clockMs : 0) / 1000;
  return {
    x: d.x + Math.sin(t * (d.freqX ?? 0) + (d.phaseX ?? 0)) * (d.ampX ?? 0),
    y: d.y + Math.sin(t * (d.freqY ?? 0) + (d.phaseY ?? 0)) * (d.ampY ?? 0),
  };
}

/** A seeded center hazard (tornado or River Dragon), each lasting 2–3 full rounds. */
export function spawnWorldEvent(rng: Rng): WorldEvent {
  return makeGlobalEffect(rng.next() < 0.55 ? "tornado" : "dragon", rng).worldEvent;
}

/** Physics view of a world event. */
export function hazardsOf(ev: WorldEvent): TurnHazards {
  if (ev.kind === "tornado") return { vortex: ev.vortex, dragon: null };
  if (ev.kind === "dragon") return { vortex: null, dragon: ev.dragon };
  return NO_HAZARDS;
}

/** Floating charged sky bubble during Lightning Storm: shooting through boosts speed and stacks 2× damage. */
export type LightningBubble = { readonly x: number; readonly y: number; readonly radius: number };
export const LIGHTNING_BUBBLE_RADIUS = 28;
export const LIGHTNING_SPEED_BOOST = 1.10;
export const LIGHTNING_DAMAGE_MULTIPLIER = 2;

/**
 * Deterministic Lightning Storm sky bubbles (bit-for-bit identical to Rust castle_engine.rs make_lightning_bubbles):
 * 4–6 well-spaced bubbles floating across the 2800px river valley sky, guaranteed well above terrain.
 */
export function makeLightningBubbles(rng: Rng, map?: WorldMapConfig): LightningBubble[] {
  const rawCount = 4 + Math.floor(rng.next() * 3);
  const count = Math.min(6, Math.max(4, rawCount));
  const getY = map ? buildWorld(map).getTerrainY : null;
  const maxYFor = (x: number): number => {
    if (!getY) return 137;
    const groundY = Math.min(getY(x), getY(x - 32), getY(x + 32));
    return Math.max(120, Math.min(365, groundY - 68));
  };
  const bubbles: LightningBubble[] = [];
  for (let i = 0; i < count; i++) {
    let placedX = 0;
    let placedY = 0;
    let placed = false;
    for (let attempt = 0; attempt < 40; attempt++) {
      const x = 680 + rng.next() * 1440;
      const maxY = maxYFor(x);
      const y = 66 + rng.next() * (maxY - 66);
      if (bubbles.every((o) => Math.abs(x - o.x) >= 125 && (x - o.x) * (x - o.x) + (y - o.y) * (y - o.y) >= 155 * 155)) {
        placedX = x;
        placedY = y;
        placed = true;
        break;
      }
    }
    if (!placed) {
      const denom = count > 1 ? count - 1 : 1;
      placedX = 710 + (i / denom) * 1380;
      const maxY = maxYFor(placedX);
      placedY = Math.min(maxY, 75 + ((i * 67) % 240));
    }
    bubbles.push({ x: Math.round(placedX), y: Math.round(placedY), radius: LIGHTNING_BUBBLE_RADIUS });
  }
  return bubbles;
}

/**
 * Sky weather (RoomState.skyWeather), lasting a random 2–3 full rounds:
 *  - clear
 *  - blood_moon: strong upward anti-gravity (gravity × BLOOD_MOON_GRAVITY_SCALE)
 *  - dark_moon: heavy gravity (gravity × DARK_MOON_GRAVITY_SCALE)
 *  - heavy_storm: extra air drag, heavy on light Ballista Arrows, minimal on heavy Catapult Boulders
 *  - lightning_storm: floating sky lightning bubbles that boost speed (1.10×) and stack 2× damage
 */
export type SkyWeather =
  | { readonly kind: "clear" }
  | { readonly kind: "blood_moon" | "dark_moon" | "heavy_storm"; readonly turnsLeft: number }
  | { readonly kind: "lightning_storm"; readonly turnsLeft: number; readonly bubbles: readonly LightningBubble[] };

export const NO_SKY_WEATHER = { kind: "clear" } as const satisfies SkyWeather;
/** Blood Moon: upward anti-gravity so shots curve upward instead of dropping. */
export const BLOOD_MOON_GRAVITY_SCALE = -0.675;
/** Dark Moon: noticeably heavier, steeper drops. */
export const DARK_MOON_GRAVITY_SCALE = 1.55;

export type SkyWeatherKind = Exclude<SkyWeather["kind"], "clear">;
export const SKY_WEATHER_KINDS: readonly SkyWeatherKind[] = ["blood_moon", "dark_moon", "heavy_storm", "lightning_storm"];

/** Gravity multiplier of the current sky (1 in normal weather). */
export function skyGravityMultiplier(sky: SkyWeather | undefined): number {
  if (sky?.kind === "blood_moon") return BLOOD_MOON_GRAVITY_SCALE;
  if (sky?.kind === "dark_moon") return DARK_MOON_GRAVITY_SCALE;
  return 1;
}

// ── ONE global effect at a time ─────────────────────────────────────────────────────────────────────────────────

/**
 * At most ONE global effect is active at any moment: tornado, River Dragon (both in RoomState.worldEvent), or Blood
 * Moon, Dark Moon, Heavy Storm, or Lightning Storm (RoomState.skyWeather). Arcane Mist is per-team and is the only thing that may overlap.
 * Every global effect lasts a random 2–3 full rounds (the dragon leaves early when hit) and is immediately replaced, at
 * the round boundary, by a DIFFERENT random effect: the same effect never comes twice in a row.
 */
export type GlobalEffectKind = "tornado" | "dragon" | SkyWeatherKind;
export const GLOBAL_EFFECT_KINDS: readonly GlobalEffectKind[] = ["tornado", "dragon", "blood_moon", "dark_moon", "heavy_storm", "lightning_storm"];
/** Relative spawn weights of the global effects. */
export const GLOBAL_EFFECT_WEIGHTS: Readonly<Record<GlobalEffectKind, number>> = { tornado: 3, dragon: 2, blood_moon: 2, dark_moon: 2, heavy_storm: 2, lightning_storm: 3 };
/** Chance that a match opens with a global effect already active (otherwise the first one starts after round 1). */
/** With effects on, turn 1 ALWAYS opens with a global effect (announced right after the wind). */
export const OPENING_EFFECT_CHANCE = 1;
/** Clear sky between two global effects: none. When one effect leaves at a round boundary, a different one arrives at once. */
export const GLOBAL_REST_TURNS = 0;

/**
 * Anti-streak memory (RoomState.weatherCooldown): turns left before a tornado may start again, turns left of the clear
 * round between effects ("sky", legacy name), the last sky kind that ended and the last global effect that ended.
 */
export type WeatherCooldown = { readonly tornado: number; readonly sky: number; readonly lastSky: SkyWeatherKind | null; readonly lastGlobal: GlobalEffectKind | null };
export const NO_WEATHER_COOLDOWN: WeatherCooldown = { tornado: 0, sky: 0, lastSky: null, lastGlobal: null };

export type WeatherSlots = { readonly worldEvent: WorldEvent; readonly skyWeather: SkyWeather; readonly cooldown?: WeatherCooldown };

/** The single active global effect, or null when the sky is clear (a legacy dual state reports the world event). */
export function activeGlobalEffect(w: Pick<WeatherSlots, "worldEvent" | "skyWeather">): GlobalEffectKind | null {
  if (w.worldEvent.kind !== "none") return w.worldEvent.kind;
  if (w.skyWeather.kind !== "clear") return w.skyWeather.kind;
  return null;
}

/** Cooldown after a global effect ends (expired or, for the dragon, hit): it may not be the next effect. */
export function cooldownAfterEnd(c: WeatherCooldown, kind: GlobalEffectKind): WeatherCooldown {
  const sky = kind === "blood_moon" || kind === "dark_moon" || kind === "heavy_storm" || kind === "lightning_storm";
  return {
    tornado: kind === "tornado" ? TORNADO_COOLDOWN_TURNS : c.tornado,
    sky: GLOBAL_REST_TURNS,
    lastSky: sky ? kind : c.lastSky,
    lastGlobal: kind,
  };
}

/** Build a fresh global effect of the given kind (2–3 full rounds). */
export function makeGlobalEffect(kind: GlobalEffectKind, rng: Rng, map?: WorldMapConfig): { worldEvent: WorldEvent; skyWeather: SkyWeather } {
  const turnsLeft = rollEventTurns(rng);
  if (kind === "tornado") return { worldEvent: { kind: "tornado", turnsLeft, vortex: makeVortex(rng) }, skyWeather: NO_SKY_WEATHER };
  if (kind === "dragon") return { worldEvent: { kind: "dragon", turnsLeft, dragon: makeDragonBlocker(rng) }, skyWeather: NO_SKY_WEATHER };
  if (kind === "lightning_storm") return { worldEvent: NO_WORLD_EVENT, skyWeather: { kind: "lightning_storm", turnsLeft, bubbles: makeLightningBubbles(rng, map) } };
  return { worldEvent: NO_WORLD_EVENT, skyWeather: { kind, turnsLeft } };
}

/** Weighted seeded pick of the next global effect, never the one that just ended (nor a tornado on cooldown). */
export function pickGlobalEffect(rng: Rng, c: WeatherCooldown): GlobalEffectKind {
  const options = GLOBAL_EFFECT_KINDS.filter((k) => k !== c.lastGlobal && !(k === "tornado" && c.tornado > 0));
  const pool = options.length > 0 ? options : GLOBAL_EFFECT_KINDS.filter((k) => k !== c.lastGlobal);
  const total = pool.reduce((a, k) => a + GLOBAL_EFFECT_WEIGHTS[k], 0);
  let r = rng.next() * total;
  for (const k of pool) {
    r -= GLOBAL_EFFECT_WEIGHTS[k];
    if (r < 0) return k;
  }
  return pool[pool.length - 1] ?? "dragon";
}

/** Match start: always open with one global effect (the draw is kept so seeded streams stay stable). */
export function initialWeather(rng: Rng, map?: WorldMapConfig): Required<WeatherSlots> {
  if (rng.next() >= OPENING_EFFECT_CHANCE) return { worldEvent: NO_WORLD_EVENT, skyWeather: NO_SKY_WEATHER, cooldown: NO_WEATHER_COOLDOWN };
  return { ...makeGlobalEffect(pickGlobalEffect(rng, NO_WEATHER_COOLDOWN), rng, map), cooldown: NO_WEATHER_COOLDOWN };
}

const tick = (turnsLeft: number): number => Math.min(turnsLeft - 1, MAX_EVENT_TURNS);

/**
 * Advance the global effect by one completed turn.
 *  - The active effect (tornado, dragon or sky weather) counts down; legacy durations are clamped to MAX_EVENT_TURNS.
 *  - Whenever no effect is active at a ROUND boundary (it just expired there, or the dragon was hit earlier in the
 *    round) a new one starts at once, lasting a whole number of rounds so both teams face it for the same number of shots.
 *  - The effect that just ended never comes straight back, and a tornado also waits TORNADO_COOLDOWN_TURNS.
 *  - Invariant: at most one global effect. A legacy snapshot holding both keeps its world event and drops the sky.
 */
export function advanceWeather(w: WeatherSlots, completedTurn: number, rng: Rng, map?: WorldMapConfig): Required<WeatherSlots> {
  let worldEvent: WorldEvent = w.worldEvent;
  let skyWeather: SkyWeather = worldEvent.kind !== "none" ? NO_SKY_WEATHER : w.skyWeather;
  const prev = w.cooldown ?? NO_WEATHER_COOLDOWN;
  let cooldown: WeatherCooldown = {
    tornado: Math.max(0, prev.tornado - 1),
    sky: Math.max(0, prev.sky - 1),
    lastSky: prev.lastSky,
    lastGlobal: prev.lastGlobal ?? null,
  };
  if (worldEvent.kind !== "none") {
    const left = tick(worldEvent.turnsLeft);
    if (left >= 1) worldEvent = { ...worldEvent, turnsLeft: left };
    else {
      cooldown = cooldownAfterEnd(cooldown, worldEvent.kind);
      worldEvent = NO_WORLD_EVENT;
    }
  } else if (skyWeather.kind !== "clear") {
    const left = tick(skyWeather.turnsLeft);
    if (left >= 1) skyWeather = skyWeather.kind === "lightning_storm" ? { ...skyWeather, turnsLeft: left } : { ...skyWeather, turnsLeft: left };
    else {
      cooldown = cooldownAfterEnd(cooldown, skyWeather.kind);
      skyWeather = NO_SKY_WEATHER;
    }
  }
  const boundary = completedTurn % TURNS_PER_ROUND === 0;
  if (boundary && worldEvent.kind === "none" && skyWeather.kind === "clear" && cooldown.sky === 0) {
    const next = makeGlobalEffect(pickGlobalEffect(rng, cooldown), rng, map);
    worldEvent = next.worldEvent;
    skyWeather = next.skyWeather;
  }
  return { worldEvent, skyWeather, cooldown };
}

// ── Effect transitions (center-camera departures, then arrivals) ───────────────────────────────────────────────

/** Center-camera showcase lengths (see pacing.ts): an arrival (title + 1-line explainer + animation) and a departure beat. */
export const EFFECT_ENTER_MS = GAME_PACING.EFFECT_ENTER_MS;
export const EFFECT_EXIT_MS = GAME_PACING.EFFECT_EXIT_MS;

/** An effect that arrives or departs: one of the five global effects, or a team's Arcane Mist. */
export type EffectChange = { readonly kind: GlobalEffectKind; readonly team?: undefined } | { readonly kind: "mist"; readonly team: TeamId };
export type EffectView = Pick<WeatherSlots, "worldEvent" | "skyWeather"> & { readonly arcaneMist: Readonly<Record<TeamId, { readonly activeTurnsLeft: number }>> };

/** What departed and what arrived between two states (departures play first, then arrivals). */
export function effectTransitions(prev: EffectView, next: EffectView): { readonly exits: readonly EffectChange[]; readonly arrivals: readonly EffectChange[] } {
  const exits: EffectChange[] = [];
  const arrivals: EffectChange[] = [];
  const a = activeGlobalEffect(prev);
  const b = activeGlobalEffect(next);
  if (a && a !== b) exits.push({ kind: a });
  for (const t of TEAMS) if (prev.arcaneMist[t].activeTurnsLeft > 0 && next.arcaneMist[t].activeTurnsLeft === 0) exits.push({ kind: "mist", team: t });
  if (b && a !== b) arrivals.push({ kind: b });
  for (const t of TEAMS) if (prev.arcaneMist[t].activeTurnsLeft === 0 && next.arcaneMist[t].activeTurnsLeft > 0) arrivals.push({ kind: "mist", team: t });
  return { exits, arrivals };
}

/** Total showcase time for a transition (the next turn's clock starts after it, so nobody loses aim time). */
export function effectShowcaseMs(prev: EffectView, next: EffectView): number {
  const { exits, arrivals } = effectTransitions(prev, next);
  return showcaseRunMs(exits.length, arrivals.length);
}

// ── Per-team comeback slot: Arcane Mist ──────────────────────────────────────────────────────────────────────────

export type ArcaneMistTeam = { readonly activeTurnsLeft: number; readonly usedCount: number };
export type ArcaneMistState = Readonly<Record<TeamId, ArcaneMistTeam>>;

export const ARCANE_MIST_TURNS = 2 * TURNS_PER_ROUND;
export const ARCANE_MIST_MAX_USES = 2;
export const ARCANE_MIST_HP_FRACTION = 0.5;
export const ARCANE_MIST_DEFICIT_FRACTION = 0.1;
export const ARCANE_MIST_PITY_FRACTION = 0.1;
/** Chance per round boundary that an eligible trailing team gets Arcane Mist. */
export const ARCANE_MIST_CHANCE = 0.5;
export const NO_ARCANE_MIST: ArcaneMistState = { A: { activeTurnsLeft: 0, usedCount: 0 }, B: { activeTurnsLeft: 0, usedCount: 0 } };

/** under 50% HP, down by ≥10% HP vs the enemy, fewer than 2 uses, not currently active. */
export function isArcaneMistEligible(hp: number, enemyHp: number, m: ArcaneMistTeam, maxHp: number = CASTLE_MAX_HP): boolean {
  return (
    hp > 0 &&
    hp < maxHp * ARCANE_MIST_HP_FRACTION &&
    enemyHp - hp >= maxHp * ARCANE_MIST_DEFICIT_FRACTION &&
    m.usedCount < ARCANE_MIST_MAX_USES &&
    m.activeTurnsLeft === 0
  );
}

/** Guaranteed once: under 10% HP (still alive) and never used yet. */
export function isArcaneMistPity(hp: number, m: ArcaneMistTeam, maxHp: number = CASTLE_MAX_HP): boolean {
  return hp > 0 && hp < maxHp * ARCANE_MIST_PITY_FRACTION && m.usedCount === 0;
}

/**
 * Advance Arcane Mist after one completed turn (call AFTER damage of that turn is applied).
 * Active mist counts down; then pity triggers immediately, and at round boundaries eligible teams may randomly trigger.
 */
export function advanceArcaneMist(
  mist: ArcaneMistState,
  hp: Readonly<Record<TeamId, number>>,
  completedTurn: number,
  rng: Rng,
  maxHp: Readonly<Record<TeamId, number>> = { A: CASTLE_MAX_HP, B: CASTLE_MAX_HP },
): ArcaneMistState {
  const boundary = completedTurn % TURNS_PER_ROUND === 0;
  const nextFor = (t: TeamId): ArcaneMistTeam => {
    const m = mist[t];
    const active = Math.max(0, m.activeTurnsLeft - 1);
    let used = m.usedCount;
    const cur: ArcaneMistTeam = { activeTurnsLeft: active, usedCount: used };
    if (isArcaneMistPity(hp[t], cur, maxHp[t])) return { activeTurnsLeft: ARCANE_MIST_TURNS, usedCount: 1 };
    if (boundary && isArcaneMistEligible(hp[t], hp[otherTeam(t)], cur, maxHp[t]) && rng.next() < ARCANE_MIST_CHANCE) {
      used = used + 1;
      return { activeTurnsLeft: ARCANE_MIST_TURNS, usedCount: Math.min(used, ARCANE_MIST_MAX_USES) };
    }
    return cur;
  };
  return { A: nextFor("A"), B: nextFor("B") };
}
