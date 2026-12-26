/**
 * Castle Siege canvas renderer: the approved v18 visual engine (Hades II twilight sky, grand twin-tower castles with
 * three perches, barricades, river vortex, middle dragon, perspective-aware Arcane Mist, particles, floats and camera)
 * driven by the LIVE authoritative GameRoom state.
 *
 * The renderer never decides anything: every frame it reads the client view (pre-shot state + queued shot animation)
 * through `read()`, replays the authoritative shot with the shared deterministic integrator (sampleTrajectory, the
 * same one the server's simulateShot uses) and layers purely cosmetic effects on top. Static layers (sky, distant
 * hills, terrain, trees, fences) are cached offscreen so the live frame stays at 60fps on phones.
 */
import { Rng } from "@/lib/games/castle-siege/clock";
import { DRAGON_RETALIATION_DAMAGE } from "@/lib/games/castle-siege/reducer";
import { lerp, smoothFactor } from "@/lib/games/castle-siege/aim-stream";
import { sampleTrajectory, type ShotInput } from "@/lib/games/castle-siege/physics";
import { AIM_CANCEL_RADIUS_PX, AIM_RING_PX, dragIntentAt, stepPanMomentum } from "@/lib/games/castle-siege/aim-zone";
import { aimPreviewDots } from "@/lib/games/castle-siege/aim-preview";
import type { RoomState, ShotRecord } from "@/lib/games/castle-siege/protocol";
import type { WeaponId } from "@/lib/games/castle-siege/weapons";
import {
  BANK_Y,
  buildWorld as buildRealWorld,
  CASTLE_W,
  CORE_H,
  CORE_W,
  damageStage as realDamageStage,
  funnelHalfWidth,
  hazardsOf,
  dragonPatrolAt,
  LIGHTNING_DAMAGE_MULTIPLIER,
  otherTeam,
  type DragonBlocker,
  type EffectView,
  type LightningBubble,
  RIVER,
  RIVER_CENTER_X,
  ROOF_H,
  SPIKES,
  TOWER_H as REAL_TOWER_H,
  TOWER_W as REAL_TOWER_W,
  WORLD_HEIGHT,
  WORLD_WIDTH,
  type CastleDef as RealCastleDef,
  type DamageStage,
  type Point,
  type Rect,
  type TeamId,
  type WorldMapConfig,
} from "@/lib/games/castle-siege/world-map";
import { gameAudio, type SoundEvent } from "@/lib/games/castle-siege/audio";
import { GAME_PACING } from "@/lib/games/castle-siege/pacing";
import { announcementItems, canAimNow, reconcileMist, type AnnounceKind, type AnnounceMode, type ShowItem } from "@/lib/games/castle-siege/choreography";
import { moonshotMultiplier, TORNADO_DAMAGE_MULTIPLIER } from "@/lib/games/castle-siege/weapons";
import {
  boulderSpin,
  CASTLE_ATLAS_URL,
  drawArrow,
  drawBallista,
  drawBoulder,
  drawCatapult,
  drawDragon,
  drawDragonFireball,
  drawFireball,
  drawRanger,
  drawTile,
  hash01,
  outlined,
  OUTLINE,
  PROPS_ATLAS_URL,
  rr,
  SPR,
  TEAM_COLOR,
  TEAM_DARK,
  type Ctx,
} from "./art";

/** Hard cap on live particles (rain splashes, debris, embers, smoke) so heavy scenes stay smooth on phones. */
const MAX_PARTICLES = 360;
/** Filter an array in place (no per-frame allocation). */
function compact<T>(arr: T[], keep: (v: T) => boolean): void {
  let n = 0;
  for (let i = 0; i < arr.length; i++) {
    const v = arr[i] as T;
    if (keep(v)) arr[n++] = v;
  }
  arr.length = n;
}

// ── Geometry adapter: the prototype's castle vocabulary mapped onto the authoritative hitboxes ─────────────────────

const BATTLEMENT_H = 30;
const KEEP_W = CASTLE_W;
const TOWER_W = REAL_TOWER_W;
const CENTER_W = CORE_W;
/** Tower shaft below the battlements, so the battlement top lands exactly on the real tower top. */
const TOWER_H = REAL_TOWER_H - BATTLEMENT_H;
/** Pointed roof spans the real roof hitbox (drawn from 8px into the battlements). */
const TOWER_ROOF_H = ROOF_H + 8;
/** Keep wall below the keep battlement, so keep + battlement == the real core hitbox. */
const KEEP_H = CORE_H - BATTLEMENT_H;
const PLATEAU_MARGIN = 70;

type CastleDef = {
  readonly team: TeamId;
  readonly keep: Rect;
  readonly battlement: Rect;
  readonly origin: Point;
  readonly origins: Readonly<Record<WeaponId, Point>>;
  readonly direction: 1 | -1;
  readonly baseY: number;
  readonly backTowerX: number;
  readonly frontTowerX: number;
  readonly centerX: number;
  readonly barricade: Rect;
  /** Full castle hitbox bounds (the aim grab zone). */
  readonly bounds: Rect;
};
type World = {
  readonly config: WorldMapConfig;
  readonly castles: Readonly<Record<TeamId, CastleDef>>;
  readonly getTerrainY: (x: number) => number;
};

function adaptCastle(c: RealCastleDef): CastleDef {
  const baseY = c.bounds.y + c.bounds.h;
  return {
    team: c.team,
    keep: { x: c.bounds.x, y: baseY - KEEP_H, w: KEEP_W, h: KEEP_H },
    battlement: { x: c.core.x, y: c.core.y, w: CENTER_W, h: BATTLEMENT_H },
    origin: c.origin,
    origins: c.origins,
    direction: c.direction,
    baseY,
    backTowerX: c.backTower.x,
    frontTowerX: c.frontTower.x,
    centerX: c.core.x,
    barricade: c.barricade,
    bounds: c.bounds,
  };
}

const adaptedWorlds = new Map<string, World>();
function buildWorld(config: WorldMapConfig): World {
  const key = JSON.stringify(config);
  const hit = adaptedWorlds.get(key);
  if (hit) return hit;
  const real = buildRealWorld(config);
  const w: World = { config, castles: { A: adaptCastle(real.castles.A), B: adaptCastle(real.castles.B) }, getTerrainY: real.getTerrainY };
  if (adaptedWorlds.size > 32) adaptedWorlds.clear();
  adaptedWorlds.set(key, w);
  return w;
}

const towerRoofY = (c: CastleDef): number => c.baseY - TOWER_H - BATTLEMENT_H;
/** Every weapon launches from the single front Ranger perch (the authoritative origin, shared by all four weapons). */
const launchOrigin = (c: CastleDef, weapon: WeaponId): Point => c.origins[weapon];
/** Where each weapon's crew station is DRAWN (cosmetic only: the shot itself always leaves from launchOrigin). */
const stationOf = (c: CastleDef, weapon: WeaponId): Point => {
  if (weapon === "ballista_arrow") return { x: c.frontTowerX + TOWER_W / 2, y: towerRoofY(c) - ROOF_H - 12 };
  if (weapon === "catapult_boulder") return { x: c.backTowerX + TOWER_W / 2, y: towerRoofY(c) - ROOF_H - 12 };
  if (weapon === "arcane_fireball") return { x: c.centerX + CENTER_W / 2, y: c.battlement.y - 12 };
  return { x: c.centerX + CENTER_W / 2, y: c.battlement.y - 64 };
};
const barricadeRect = (c: CastleDef): Rect => c.barricade;

export const fmtTime = (sec: number): string => {
  const s = Math.max(0, Math.floor(sec));
  return String(Math.floor(s / 60)).padStart(2, "0") + ":" + String(s % 60).padStart(2, "0");
};

/** Deck positions measured from the outer edge (scaled from the prototype's 220px keep). */
function crewTargetsRaw(weapon: WeaponId): CrewPos {
  if (weapon === "ballista_arrow") return { ranger: 104, knight: 58, mage: 26 };
  if (weapon === "catapult_boulder") return { knight: 100, ranger: 56, mage: 24 };
  return { mage: 108, knight: 58, ranger: 26 };
}

function crewTargets(weapon: WeaponId): CrewPos {
  const t = crewTargetsRaw(weapon);
  const k = KEEP_W / 220;
  return { mage: t.mage * k, knight: t.knight * k, ranger: t.ranger * k };
}

// ── Runtime render model ─────────────────────────────────────────────────────────────────────────────────────

type Phase = "aim" | "flight" | "retaliate" | "settle" | "over";
type Retaliation = { shooter: TeamId; t: number; fired: boolean; hit: boolean; fromX: number; fromY: number; hpBefore: number };
type Particle = { x: number; y: number; vx: number; vy: number; life: number; maxLife: number; size: number; color: string; kind: "debris" | "smoke" | "ember" | "spark" | "drop" | "dust"; rot: number; vr: number; grav: number };
type CrewPos = { mage: number; knight: number; ranger: number };
type ImpactBurst = { x: number; y: number; age: number; life: number; weapon: WeaponId | "splash" | "coreflash" | "burnflash" | "critflash" | "lightningflash"; big: boolean };
type FloatText = { x: number; y: number; text: string; color: string; age: number; big: boolean; huge?: boolean; dur?: number };
type FinaleMeteor = { x: number; y: number; vx: number; vy: number; r: number; age: number; targetY: number; hit: boolean };
type FinaleDebris = {
  x: number;
  y: number;
  vx: number;
  vy: number;
  w: number;
  h: number;
  rot: number;
  vr: number;
  color: string;
  kind: "stone" | "roof" | "timber";
  bounces: number;
  life: number;
  maxLife: number;
};
type VictoryFinale = {
  readonly winner: TeamId;
  readonly loser: TeamId;
  readonly coreKo: boolean;
  readonly stage0Dur: number;
  readonly preHp: number;
  t: number;
  quakeSfx: boolean;
  cameraCut: boolean;
  swoopSfx: boolean;
  chargeSfx: boolean;
  breathSfx: boolean;
  crackSfx: boolean;
  exploded: boolean;
  notified: boolean;
  zoom: number;
  meteorTimer: number;
  meteors: FinaleMeteor[];
  debris: FinaleDebris[];
};
type CastleFx = { cracks: number; notches: number[]; scorch: { x: number; y: number; r: number }[]; rubbleT: number };
type Aim = { angleDeg: number; power: number; dir: 1 | -1 };
/** depth (cos θ) is set while the tornado holds the shot: > 0 in front of the funnel, < 0 behind it. */
type FlightFrame = { readonly x: number; readonly y: number; readonly vx: number; readonly vy: number; readonly spin?: number; readonly depth?: number; readonly theta?: number; readonly lightningLevel?: number };
type LightningEvent = { readonly step: number; readonly bubbleIdx: number; readonly x: number; readonly y: number; readonly level: number };
type LightningBolt = { readonly x: number; readonly y: number; age: number; readonly dur: number; readonly seed: number; readonly level: number };
type PoppedBubble = { age: number; readonly level: number };
type Flight = {
  readonly frames: readonly FlightFrame[];
  readonly vortexHits: readonly number[];
  readonly ejectIdx: number;
  readonly lightningEvents: readonly LightningEvent[];
  readonly lightningHits: number;
  readonly airSec: number;
  readonly moonshotMult: number;
  readonly afterWinner: TeamId | null;
  readonly shot: ShotRecord;
  readonly impact: Point;
};
/** An effect that arrives or departs (center-camera announcement): a global effect or a team's Arcane Mist. */
export type { AnnounceKind, AnnounceMode };
/** Showcase lengths (s), from the shared pacing config: arrivals, departures, and the beats around them. */
export const SHOWCASE_S = GAME_PACING.EFFECT_ENTER_MS / 1000;
export const SHOWCASE_OUT_S = GAME_PACING.EFFECT_EXIT_MS / 1000;
const POST_SHOT_S = GAME_PACING.POST_SHOT_DELAY_MS / 1000;
const BETWEEN_S = GAME_PACING.BETWEEN_EVENTS_MS / 1000;
/** Arrival / departure animation length inside a showcase (s). */
const FX_IN_S = 1.4;
type WorldEventKind = "none" | "tornado" | "dragon";
type SkyWeatherKind = "none" | "bloodmoon" | "darkmoon" | "storm" | "lightning";

type Game = {
  world: World;
  seed: number;
  names: Record<TeamId, string>;
  myTeam: TeamId | null;
  hp: Record<TeamId, number>;
  fx: Record<TeamId, CastleFx>;
  turnNumber: number;
  active: TeamId;
  weapons: Record<TeamId, WeaponId>;
  wind: number;
  /** Vertical wind (px/s², + down). */
  windY: number;
  phase: Phase;
  phaseT: number;
  aim: Record<TeamId, Aim>;
  dragging: boolean;
  flight: Flight | null;
  flightShooter: TeamId;
  flightWeapon: WeaponId;
  flightT: number;
  firedAt: number;
  vortexSfxIdx: number;
  ejectSfxIdx: number;
  lightningEventIdx: number;
  lightningBubbles: LightningBubble[];
  lightningBolts: LightningBolt[];
  lightningFlash: number;
  coreKoFlash: number;
  explosionFlash: number;
  wasPlaying: boolean;
  finale: VictoryFinale | null;
  poppedBubbles: Map<number, PoppedBubble>;
  showcase: (ShowItem & { t: number; dur: number; key: number; cam: boolean }) | null;
  /** Departures first, then arrivals; played one by one at the map center, BETWEEN_S apart. */
  showQueue: ShowItem[];
  /** The match-start wind announcement already played (or was skipped on reconnect). */
  windAnnounced: boolean;
  /** Seconds to wait before the next queued showcase starts. */
  showDelay: number;
  /** g.time of the last impact (the queue starts POST_SHOT_S after it). */
  impactAt: number;
  /** Effects in the last synced state (to detect departures / arrivals). */
  effView: EffectView | null;
  /** Arcane Mist as DRAWN (lags the state while its departure / arrival plays). */
  mistShown: Record<TeamId, boolean>;
  /** The patrolling River Dragon's definition and its clock (ms since the match started). */
  dragonDef: DragonBlocker | null;
  dragonClockMs: number;
  /** The dragon left through his retaliation (no separate departure beat). */
  dragonGone: boolean;
  announceSeq: number;
  synced: boolean;
  panV: number;
  myTurn: boolean;
  aimCancel: boolean;
  cam: number;
  camTarget: number | null;
  follow: boolean;
  camHold: number;
  camFocusedTurn: number;
  /** Local ms when the server's turn clock starts (no aiming before it). */
  turnStartsAtLocal: number | null;
  userPanned: boolean;
  shake: number;
  particles: Particle[];
  floats: FloatText[];
  dragPoint: Point | null;
  dragOrigin: Point | null;
  bursts: ImpactBurst[];
  crewD: Record<TeamId, CrewPos>;
  hazards: { vortex: boolean; skyDragon: boolean };
  worldEvent: WorldEventKind;
  tornadoLeft: number;
  weather: SkyWeatherKind;
  weatherLeft: number;
  matchTime: number;
  mistLeft: Record<TeamId, number>;
  retaliation: Retaliation | null;
  barricadeIntact: Record<TeamId, boolean>;
  skipTurns: Record<TeamId, number>;
  banner: string;
  bannerT: number;
  /** Recent projectile positions; sw = held by the tornado (that stretch is drawn by the depth-layered swirl ribbon); ll = lightning stack level. */
  trail: { x: number; y: number; sw: boolean; ll?: number }[];
  winner: TeamId | null;
  time: number;
  dragonX: number;
  messageT: number;
  recoil: Record<TeamId, number>;
  prevRubble: Record<TeamId, boolean>;
  /** Another player is live-aiming this turn (PLAYER_AIMING). */
  remoteAiming: boolean;
  /** Shared ShotInput fields for this turn (map, hazards, weather, barricades) for the aim preview. */
  shotBase: Omit<ShotInput, "team" | "weapon" | "angleDeg" | "power" | "wind" | "windY">;
};

const newFx = (): CastleFx => ({ cracks: 0, notches: [], scorch: [], rubbleT: 0 });

/** What the renderer reads from React every frame. */
export type ArenaFrameInput = {
  /** Authoritative state on screen (the PRE-shot state while a shot animation is queued). */
  readonly state: RoomState;
  readonly animation: { readonly shot: ShotRecord; readonly startedAtLocal: number; readonly after: RoomState } | null;
  readonly serverOffsetMs: number;
  readonly myTeam: TeamId | null;
  readonly names: Readonly<Record<TeamId, string>>;
  /** Local player's selected weapon + aim (used for their own perch). */
  readonly myWeapon: WeaponId;
  readonly myAim: { readonly angleDeg: number; readonly power: number };
  /** Another player's live aim (PLAYER_AIMING), if any. */
  readonly remoteAim: { readonly angleDeg: number; readonly power: number; readonly weapon: WeaponId } | null;
  readonly dragging: boolean;
  /** Drag anchor + pointer in SCREEN (CSS px) coordinates relative to the canvas. */
  readonly dragOriginScreen: Point | null;
  readonly dragPointScreen: Point | null;
  /** It is the local player's turn to shoot (drives the castle aim cue). */
  readonly myTurn: boolean;
  /** The live aim drag is back inside the cancel radius (release = no shot). */
  readonly aimCancel: boolean;
};

export type ArenaHudInfo = {
  readonly matchTime: number;
  readonly banner: string;
  readonly bannerVisible: boolean;
  /** The weather/hazard announcement currently playing (t = seconds since it started). */
  readonly announce: { readonly kind: AnnounceKind; readonly mode: AnnounceMode; readonly team: TeamId | null; readonly key: number; readonly t: number; readonly dur: number } | null;
};

export type ArenaRenderer = {
  /** Screen (CSS px relative to the canvas) -> world coordinates. */
  toWorld(p: Point): Point;
  panBy(dxScreen: number): void;
  /** Release a pan drag with the pointer's velocity (screen px/s) for a smooth momentum glide. */
  fling(pointerVx: number): void;
  stopMomentum(): void;
  /** Whether a pointer-down at this screen point grabs the local player's castle / active perch to aim. */
  aimZoneHit(p: Point): boolean;
  /** THE aim gate: true only when this player may aim and shoot right now (see choreography.canAimNow). */
  canAim(): boolean;
  resetCamera(): void;
  hud(): ArenaHudInfo;
  destroy(): void;
};

const SOUND_FOR_LAUNCH: Readonly<Record<WeaponId, SoundEvent>> = {
  ballista_arrow: "launch_arrow",
  catapult_boulder: "launch_boulder",
  arcane_fireball: "launch_fireball",
  dragon_strike: "launch_dragon",
};
const play = (e: SoundEvent, volume = 1): void => {
  void gameAudio().play(e, volume);
};
const roundsLeft = (turns: number): number => Math.max(0, Math.ceil(turns / 2));

export type AnnounceInfo = { readonly kind: AnnounceKind; readonly mode: AnnounceMode; readonly team: TeamId | null; readonly key: number; readonly dur: number };

const victoryFinaleListeners = new Set<() => void>();
/** Subscribe to the end of the Victory Dragon game-over cinematic (so the Victory modal fades in right after the explosion). */
export function onVictoryFinaleReady(cb: () => void): () => void {
  victoryFinaleListeners.add(cb);
  return () => {
    victoryFinaleListeners.delete(cb);
  };
}
function notifyVictoryFinaleReady(): void {
  for (const cb of victoryFinaleListeners) cb();
}

const CAM_OVERPAN = 30;

export function createArenaRenderer(
  canvas: HTMLCanvasElement,
  wrap: HTMLElement,
  read: () => ArenaFrameInput,
  /** Called when a weather / hazard announcement starts (and with null when it ends). */
  onAnnounce: (a: AnnounceInfo | null) => void = () => undefined,
): ArenaRenderer {
  const ctx = canvas.getContext("2d");
  const castleImg: { current: HTMLImageElement | null } = { current: null };
  const propsImg: { current: HTMLImageElement | null } = { current: null };
  const fogViewRef: { current: TeamId | null } = { current: null };
  // Remote live-aim interpolation state (client-only, never game state).
  let remoteShown: { angleDeg: number; power: number } | null = null;
  let remoteTarget: { angleDeg: number; power: number } | null = null;
  let remoteKey = "";
  let remoteTeam: TeamId = "A";
  const sizeRef = { current: { w: 800, h: 400, dpr: 1 } };
  let CASTLE_MAX_HP = 300;
  const damageStage = (hp: number): DamageStage => realDamageStage(hp, CASTLE_MAX_HP);
  // Live hazard geometry (from RoomState.worldEvent).
  // Wide funnel squarely on the river; its silhouette is the exact physics capture shape (funnelHalfWidth).
  let VORTEX: { cx: number; topY: number; bottomY: number; r: number } = { cx: RIVER_CENTER_X, topY: -40, bottomY: RIVER.surfaceY, r: 120 };
  let SKY_DRAGON = { x: RIVER_CENTER_X, y: 205, rx: 62, ry: 40, radius: 52 };
  const vortexHalfWidth = (y: number): number => funnelHalfWidth(VORTEX.r, VORTEX.topY, VORTEX.bottomY, y);
  const teamNameOf = (g: Game, t: TeamId): string => g.names[t];

  for (const [ref, url] of [[castleImg, CASTLE_ATLAS_URL], [propsImg, PROPS_ATLAS_URL]] as const) {
    const img = new Image();
    img.decoding = "async";
    img.src = url;
    ref.current = img;
  }

  const first = read();
  const g: Game = {
    world: buildWorld(first.state.map),
    seed: first.state.map.seed,
    names: { ...first.names },
    myTeam: first.myTeam,
    hp: { A: first.state.castles.A.hp, B: first.state.castles.B.hp },
    fx: { A: newFx(), B: newFx() },
    turnNumber: first.state.turn?.number ?? 0,
    active: first.state.turn?.team ?? "A",
    weapons: { A: "ballista_arrow", B: "ballista_arrow" },
    wind: first.state.turn?.wind ?? 0,
    windY: first.state.turn?.windY ?? 0,
    phase: "aim",
    phaseT: 0,
    aim: { A: { angleDeg: 45, power: 0.6, dir: 1 }, B: { angleDeg: 45, power: 0.6, dir: 1 } },
    dragging: false,
    flight: null,
    flightShooter: "A",
    flightWeapon: "ballista_arrow",
    flightT: 0,
    firedAt: first.animation?.shot.firedAt ?? first.state.lastShot?.firedAt ?? -1,
    vortexSfxIdx: -1,
    ejectSfxIdx: -1,
    lightningEventIdx: 0,
    lightningBubbles: [],
    lightningBolts: [],
    lightningFlash: 0,
    coreKoFlash: 0,
    explosionFlash: 0,
    wasPlaying: first.state.phase === "playing",
    finale: null,
    poppedBubbles: new Map(),
    showcase: null,
    showQueue: [],
    windAnnounced: false,
    showDelay: 0,
    impactAt: -100,
    effView: null,
    mistShown: { A: false, B: false },
    dragonDef: null,
    dragonClockMs: 0,
    dragonGone: false,
    announceSeq: 0,
    synced: false,
    panV: 0,
    myTurn: first.myTurn,
    aimCancel: false,
    cam: 0,
    camTarget: null,
    follow: false,
    camHold: 0,
    camFocusedTurn: 0,
    turnStartsAtLocal: null,
    userPanned: false,
    shake: 0,
    particles: [],
    floats: [],
    dragPoint: null,
    dragOrigin: null,
    bursts: [],
    crewD: { A: crewTargets("ballista_arrow"), B: crewTargets("ballista_arrow") },
    hazards: { vortex: false, skyDragon: false },
    worldEvent: "none",
    tornadoLeft: 0,
    weather: "none",
    weatherLeft: 0,
    matchTime: 0,
    mistLeft: { A: 0, B: 0 },
    retaliation: null,
    barricadeIntact: { A: true, B: true },
    skipTurns: { A: 0, B: 0 },
    banner: "",
    bannerT: 0,
    trail: [],
    winner: null,
    time: 0,
    dragonX: 800,
    messageT: 0,
    recoil: { A: 0, B: 0 },
    remoteAiming: false,
    prevRubble: { A: first.state.castles.A.hp <= 0, B: first.state.castles.B.hp <= 0 },
    shotBase: { map: first.state.map },
  };

  const viewWidth = (): number => {
    const { w, h } = sizeRef.current;
    return Math.min(WORLD_WIDTH + CAM_OVERPAN * 2, (w / h) * WORLD_HEIGHT);
  };
  const clampCam = (c: number): number => {
    const minCam = -CAM_OVERPAN;
    const maxCam = Math.max(minCam, WORLD_WIDTH + CAM_OVERPAN - viewWidth());
    return Math.min(Math.max(c, minCam), maxCam);
  };
  /** Frame active shooter with ~13% screen width behind their castle (10–15% more thumb room than edge-clamped classic). */
  const shooterCam = (team: TeamId): number => {
    const vw = viewWidth();
    const cs = g.world.castles[team];
    if (team === "A") return clampCam(Math.max(cs.keep.x - vw * 0.13, cs.origin.x - vw * 0.45));
    return clampCam(Math.min(cs.keep.x + KEEP_W - vw * 0.87, cs.origin.x - vw * 0.55));
  };
  /** Visual HP keeps the doomed castle standing under Dragon Firebreath until the Stage 4 explosion blows it apart. */
  const visualHp = (team: TeamId): number => {
    if (g.finale && g.finale.loser === team && !g.finale.exploded) return Math.max(1, g.finale.preHp);
    return g.hp[team];
  };
  /** THE aim gate (ring, drag start, fire): only when it is truly this player's moment to shoot. */
  const aimReady = (): boolean => canAimNow(g, Date.now());
  const screenToWorld = (p: Point): Point => {
    const { h } = sizeRef.current;
    const scale = h / WORLD_HEIGHT;
    return { x: p.x / scale + g.cam, y: p.y / scale };
  };

  /**
   * Where every shot visibly leaves: EXACTLY the authoritative launch point (the front Ranger perch). Replays and aim
   * dots are drawn on the raw physics path, with no cosmetic blending, so what you see is a true parabola.
   */
  const muzzleOf = (team: TeamId, weapon: WeaponId): Point => launchOrigin(g.world.castles[team], weapon);

  // ── effect showcases: departures, then arrivals, each at the map center ──
  /** Show (or hide) one effect in the DRAWN world. */
  const applyDisplay = (kind: AnnounceKind, team: TeamId | null, on: boolean): void => {
    if (kind === "wind") return;
    if (kind === "mist") {
      if (team) g.mistShown[team] = on;
    } else if (kind === "tornado" || kind === "dragon") {
      if (on) g.worldEvent = kind;
      else if (g.worldEvent === kind) g.worldEvent = "none";
    } else {
      const w: SkyWeatherKind =
        kind === "blood_moon" ? "bloodmoon"
        : kind === "dark_moon" ? "darkmoon"
        : kind === "heavy_storm" ? "storm"
        : "lightning";
      if (on) g.weather = w;
      else if (g.weather === w) g.weather = "none";
    }
  };
  const startShowcase = (item: ShowItem): void => {
    g.announceSeq++;
    const dur = item.mode === "in" ? SHOWCASE_S : SHOWCASE_OUT_S;
    // Every announcement takes every player's camera to the map center for its whole length.
    g.showcase = { ...item, t: 0, dur, key: g.announceSeq, cam: true };
    onAnnounce({ ...item, key: g.announceSeq, dur });
    g.userPanned = false;
    g.panV = 0;
    if (item.mode === "in") {
      applyDisplay(item.kind, item.team, true);
      if (item.kind === "blood_moon") play("blood_moon", 0.95);
      else if (item.kind === "dark_moon") play("dark_moon", 0.95);
      else if (item.kind === "mist") play("mist_in", 0.9);
      else if (item.kind === "wind") play("wind_gust", 1);
      else if (item.kind === "lightning_storm") {
        play("weather_shift", 0.8);
        play("lightning_strike", 0.65);
      } else play("weather_shift", 0.9);
      if (item.kind === "dragon") play("dragon_hit", 0.4);
      if (item.kind === "tornado") play("vortex_eject", 0.5);
    } else play("effect_out", 0.85);
  };
  const endShowcase = (): void => {
    const sc = g.showcase;
    if (!sc) return;
    if (sc.mode === "out") applyDisplay(sc.kind, sc.team, false);
    g.showcase = null;
    onAnnounce(null);
    if (g.showQueue.length > 0) g.showDelay = BETWEEN_S;
    else g.camHold = Math.max(g.camHold, BETWEEN_S);
  };
  /** Visibility (0..1) of an effect while its arrival / departure plays; 1 otherwise. */
  const effectVis = (kind: AnnounceKind, team: TeamId | null = null): number => {
    const sc = g.showcase;
    if (!sc || sc.kind !== kind || (kind === "mist" && sc.team !== team)) return 1;
    if (sc.mode === "in") return easeOutCubic(sc.t / FX_IN_S);
    const k = Math.min(1, sc.t / Math.max(0.1, sc.dur - 0.3));
    return 1 - k * k * (3 - 2 * k);
  };
  /** Extra emphasis (0..1) during an effect's arrival showcase (bold hero cues), fading out near its end. */
  const showcaseBoost = (kind: AnnounceKind): number => {
    const sc = g.showcase;
    if (!sc || sc.kind !== kind || sc.mode !== "in") return 0;
    return Math.min(1, sc.t / 0.6) * Math.min(1, Math.max(0, (sc.dur - sc.t) / 0.8));
  };
  /** Where the patrolling River Dragon is right now (during a replay: on the shot's own dragon clock). */
  const dragonNow = (): Point => {
    if (!g.dragonDef) return { x: SKY_DRAGON.x, y: SKY_DRAGON.y };
    return dragonPatrolAt(g.dragonDef, g.dragonClockMs);
  };

  // ── authoritative sync ──

  const startFlight = (shot: ShotRecord, pre: RoomState, afterWinner: TeamId | null): void => {
    const input: ShotInput = {
      map: pre.map,
      team: shot.team,
      weapon: shot.weapon,
      angleDeg: shot.angleDeg,
      power: shot.power,
      wind: shot.wind,
      windY: shot.windY,
      hazards: hazardsOf(pre.worldEvent),
      skyWeather: pre.skyWeather,
      barricades: pre.barricadeIntact,
      dragonClockMs: shot.dragonClockMs ?? 0,
    };
    const pts = sampleTrajectory(input, { everySteps: 1 });
    let entered = -1;
    let ejectIdx = -1;
    const lightningEvents: LightningEvent[] = [];
    let maxLightningLevel = 0;
    let airSteps = 0;
    // The exact physics path (no blending): the projectile's heading always matches the curve it is drawn along.
    const shown = pts;
    const frames: FlightFrame[] = pts.map((p0i, i) => {
      const p = shown[i] ?? p0i;
      const prev = shown[Math.max(0, i - 1)] ?? p;
      const next = shown[Math.min(pts.length - 1, i + 1)] ?? p;
      const a = i === 0 ? p : prev;
      const b = i === 0 ? next : p;
      if (i >= 1 && !p0i.swirl) airSteps++;
      if (p0i.swirl && entered < 0) entered = i;
      if (!p0i.swirl && entered >= 0 && ejectIdx < 0) ejectIdx = i;
      if (p0i.lightningHit) {
        lightningEvents.push({
          step: i,
          bubbleIdx: p0i.lightningHit.bubbleIdx,
          x: p0i.lightningHit.x,
          y: p0i.lightningHit.y,
          level: p0i.lightningHit.level,
        });
      }
      const ll = p0i.lightningLevel ?? 0;
      if (ll > maxLightningLevel) maxLightningLevel = ll;
      const f: FlightFrame = { x: p.x, y: p.y, vx: (b.x - a.x) * 60, vy: (b.y - a.y) * 60, ...(ll > 0 ? { lightningLevel: ll } : {}) };
      if (p0i.swirl) return { ...f, spin: 1, depth: p0i.swirl.depth, theta: p0i.swirl.theta };
      return entered >= 0 ? { ...f, spin: 1 } : f;
    });
    const lastAirSec = pts[pts.length - 1]?.airSec;
    const airSec = lastAirSec !== undefined ? lastAirSec : airSteps / 60;
    const moonshotMult = moonshotMultiplier(airSec);
    g.flight = {
      frames,
      vortexHits: entered >= 0 ? [entered] : [],
      ejectIdx,
      lightningEvents,
      lightningHits: Math.max(lightningEvents.length, maxLightningLevel),
      airSec,
      moonshotMult,
      afterWinner,
      shot,
      impact: { x: shot.impactX, y: shot.impactY },
    };
    g.flightShooter = shot.team;
    g.flightWeapon = shot.weapon;
    g.weapons[shot.team] = shot.weapon;
    g.aim[shot.team] = { angleDeg: shot.angleDeg, power: shot.power, dir: 1 };
    g.flightT = 0;
    g.vortexSfxIdx = -1;
    g.ejectSfxIdx = -1;
    g.lightningEventIdx = 0;
    g.phase = "flight";
    g.phaseT = 0;
    g.follow = true;
    g.trail = [];
    g.recoil[shot.team] = 1;
    g.userPanned = false;
    play(SOUND_FOR_LAUNCH[shot.weapon], 0.9);
    if (shot.weapon === "catapult_boulder") play("catapult_heavy");
  };

  const spawnBurst = (g: Game, x: number, y: number, kind: "stone" | "dirt" | "splash" | "fire" | "wood", power: number): void => {
    const n = kind === "stone" ? 16 : 12;
    for (let i = 0; i < n; i++) {
      const a = -Math.PI * (0.15 + Math.random() * 0.7);
      const sp = (80 + Math.random() * 220) * power;
      const color = kind === "stone" ? (Math.random() < 0.5 ? "#A9BCC0" : "#8FA3A8") : kind === "splash" ? "#8FD0F2" : kind === "fire" ? (Math.random() < 0.5 ? "#FFB13B" : "#F25C2A") : kind === "wood" ? "#A56B3C" : "#8A6A3E";
      g.particles.push({
        x, y, vx: Math.cos(a) * sp * (Math.random() < 0.5 ? -1 : 1), vy: Math.sin(a) * sp,
        life: 0, maxLife: 0.7 + Math.random() * 0.6, size: kind === "stone" ? 4 + Math.random() * 6 : 3 + Math.random() * 4,
        color, kind: kind === "splash" ? "drop" : kind === "fire" ? "ember" : kind === "stone" ? "debris" : "dust",
        rot: Math.random() * 6, vr: (Math.random() - 0.5) * 12, grav: kind === "fire" ? -20 : 700,
      });
    }
    for (let i = 0; i < 6; i++) {
      g.particles.push({
        x: x + (Math.random() - 0.5) * 16, y, vx: (Math.random() - 0.5) * 40, vy: -30 - Math.random() * 40,
        life: 0, maxLife: 1.2 + Math.random() * 0.6, size: 8 + Math.random() * 8,
        color: kind === "splash" ? "rgba(220,240,255,0.7)" : "rgba(120,110,100,0.55)", kind: "smoke", rot: 0, vr: 0, grav: -10,
      });
    }
  };

  const c0x = (team: TeamId): number => g.world.castles[team].keep.x + KEEP_W / 2;
  const c0y = (team: TeamId): number => Math.max(70, towerRoofY(g.world.castles[team]) - TOWER_ROOF_H - 50);

  const triggerLightningStrike = (ev: LightningEvent): void => {
    g.lightningBolts.push({
      x: ev.x,
      y: ev.y,
      age: 0,
      dur: 0.34,
      seed: Math.floor(g.time * 1000) + ev.bubbleIdx * 97 + ev.level * 31,
      level: ev.level,
    });
    g.lightningFlash = Math.min(1, 0.72 + ev.level * 0.12);
    g.shake = Math.max(g.shake, 7 + ev.level * 2);
    g.poppedBubbles.set(ev.bubbleIdx, { age: 0, level: ev.level });
    g.bursts.push({ x: ev.x, y: ev.y, age: 0, life: 0.55, weapon: "lightningflash", big: ev.level >= 2 });
    const sparkCount = 18 + ev.level * 6;
    for (let k = 0; k < sparkCount; k++) {
      const a = Math.random() * Math.PI * 2;
      const sp = 110 + Math.random() * (240 + ev.level * 40);
      const col = k % 4 === 0 ? "#FFFFFF" : k % 4 === 1 ? "#6FF5FF" : k % 4 === 2 ? "#FFE680" : "#5CB8FF";
      g.particles.push({
        x: ev.x,
        y: ev.y,
        vx: Math.cos(a) * sp,
        vy: Math.sin(a) * sp - 30,
        life: 0,
        maxLife: 0.32 + Math.random() * 0.35,
        size: 1.6 + Math.random() * 2.4,
        color: col,
        kind: "spark",
        rot: 0,
        vr: 0,
        grav: 160,
      });
    }
    const mult = Math.pow(LIGHTNING_DAMAGE_MULTIPLIER, ev.level);
    g.floats.push({
      x: ev.x,
      y: Math.max(54, ev.y - 34),
      text: "⚡ " + mult + "×!",
      color: ev.level >= 2 ? "#FFE680" : "#7FF6FF",
      age: 0,
      big: true,
    });
    play("lightning_strike", 0.95);
  };

  const resolveImpact = (): void => {
    const fl = g.flight;
    if (!fl) return;
    while (g.lightningEventIdx < fl.lightningEvents.length) {
      const ev = fl.lightningEvents[g.lightningEventIdx];
      g.lightningEventIdx++;
      if (ev) triggerLightningStrike(ev);
    }
    const shot = fl.shot;
    const impact = fl.impact;
    const weapon = shot.weapon;
    const river = shot.miss === "river";
    const lightningHits = fl.lightningHits;
    const lightningMult = lightningHits > 0 ? Math.pow(LIGHTNING_DAMAGE_MULTIPLIER, lightningHits) : 1;
    g.bursts.push({ x: impact.x, y: river ? RIVER.surfaceY : impact.y, age: 0, life: 0.6, weapon: river ? "splash" : weapon, big: shot.hitTeam !== null });
    if (shot.hitTeam) {
      const team = shot.hitTeam;
      const ricochet = team === shot.team;
      const fx = g.fx[team];
      fx.cracks += shot.damage / 40;
      if (shot.hitPart === "roof" || Math.random() < 0.5) fx.notches.push(Math.floor(Math.random() * 7));
      const c = g.world.castles[team];
      fx.scorch.push({ x: Math.min(Math.max(impact.x, c.keep.x + 8), c.keep.x + KEEP_W - 8), y: Math.min(Math.max(impact.y, c.battlement.y + 8), c.keep.y + KEEP_H - 8), r: weapon === "catapult_boulder" ? 22 : weapon === "arcane_fireball" ? 26 : 12 });
      const proc = shot.proc !== "none";
      const procName = shot.proc === "burn" ? "BURN!" : "CRIT!";
      const zoneName = shot.hitPart === "core" ? "CORE" : shot.hitPart === "tower" ? "GLANCE" : "HIT";
      const isCoreKo = shot.hitPart === "core";
      // Tornado-supercharged or Lightning-charged shots display a vivid callout over the castle.
      const charged = fl.ejectIdx >= 0;
      const lightningPrefix = lightningHits > 0 ? "⚡ " + lightningMult + "× LIGHTNING! " : "";
      const label = lightningPrefix + (charged ? TORNADO_DAMAGE_MULTIPLIER + "× TORNADO! " : "") + (ricochet ? "VORTEX RICOCHET! " : zoneName + (proc ? " + " + procName + " " : " ")) + "-" + shot.damage;
      const procColor = shot.proc === "burn" ? "#FF5CC8" : "#FFD35A";
      const floatColor = lightningHits > 0 ? (lightningHits >= 2 ? "#FFE680" : "#7FF6FF") : charged ? "#7FF6FF" : proc ? procColor : shot.hitPart === "core" ? "#FFD35A" : shot.hitPart === "tower" ? "#D8E4EA" : "#FFFFFF";
      const baseFloatY = Math.max(70, towerRoofY(c) - TOWER_ROOF_H - 24);
      const isFatal = Boolean(fl.afterWinner);
      if (isFatal) {
        // Keep the game-ending blow completely clean: ONE huge KO callout, no damage/moonshot/crit clutter.
        g.floats.push({
          x: c.keep.x + KEEP_W / 2,
          y: Math.max(66, baseFloatY - 12),
          text: isCoreKo ? "👑 CENTER CORE KO!" : "💥 KO!",
          color: "#FFD85E",
          age: 0,
          big: true,
          huge: true,
          dur: 2.3,
        });
        g.coreKoFlash = 1.0;
        g.shake = Math.max(g.shake, 22);
        play("core_ko", 1.0);
      } else {
        g.floats.push({
          x: c.keep.x + KEEP_W / 2,
          y: baseFloatY,
          text: label,
          color: floatColor,
          age: 0,
          big: lightningHits > 0 || charged || proc,
        });
        if (fl.moonshotMult >= 1.5) {
          g.floats.push({
            x: c.keep.x + KEEP_W / 2,
            y: Math.max(46, baseFloatY - 34),
            text: "🌙 MOONSHOT ×" + fl.moonshotMult.toFixed(2) + "!",
            color: "#FFE98A",
            age: -0.18,
            big: true,
            dur: 2.2,
          });
        }
      }
      if (lightningHits > 0) {
        g.bursts.push({ x: impact.x, y: impact.y, age: 0, life: 0.72, weapon: "lightningflash", big: true });
        g.lightningBolts.push({ x: impact.x, y: impact.y, age: 0, dur: 0.28, seed: Math.floor(g.time * 1000) + 777, level: lightningHits });
        g.lightningFlash = Math.max(g.lightningFlash, 0.48);
        for (let i = 0; i < 26; i++) {
          const a = Math.random() * Math.PI * 2;
          const sp = 140 + Math.random() * 300;
          const col = i % 4 === 0 ? "#FFFFFF" : i % 4 === 1 ? "#6FF5FF" : i % 4 === 2 ? "#FFE680" : "#58B8FF";
          g.particles.push({ x: impact.x, y: impact.y, vx: Math.cos(a) * sp, vy: Math.sin(a) * sp - 80, life: 0, maxLife: 0.45 + Math.random() * 0.4, size: 1.8 + Math.random() * 2.6, color: col, kind: "spark", rot: 0, vr: 0, grav: 280 });
        }
        g.shake = Math.max(g.shake, 13 + lightningHits * 3);
      }
      if (charged) {
        g.bursts.push({ x: impact.x, y: impact.y, age: 0, life: 0.7, weapon: "critflash", big: true });
        for (let i = 0; i < 22; i++) {
          const a = Math.random() * Math.PI * 2;
          const sp = 140 + Math.random() * 280;
          g.particles.push({ x: impact.x, y: impact.y, vx: Math.cos(a) * sp, vy: Math.sin(a) * sp - 80, life: 0, maxLife: 0.45 + Math.random() * 0.4, size: 1.6 + Math.random() * 2.4, color: i % 3 === 0 ? "#FFE38A" : i % 3 === 1 ? "#8FF7FF" : "#C9A8FF", kind: "spark", rot: 0, vr: 0, grav: 300 });
        }
        g.shake = Math.max(g.shake, 14);
      }
      if (shot.hitPart === "core") g.bursts.push({ x: impact.x, y: impact.y, age: 0, life: 0.7, weapon: "coreflash", big: true });
      if (proc) g.bursts.push({ x: impact.x, y: impact.y, age: 0, life: 0.6, weapon: shot.proc === "burn" ? "burnflash" : "critflash", big: true });
      spawnBurst(g, impact.x, impact.y, weapon === "arcane_fireball" || weapon === "dragon_strike" ? "fire" : "stone", weapon === "catapult_boulder" ? 1.3 : 1);
      if (weapon !== "ballista_arrow") {
        for (let i = 0; i < 16; i++) {
          const a = Math.random() * Math.PI * 2;
          const sp = 120 + Math.random() * 260;
          const color = weapon === "arcane_fireball" ? (i % 2 ? "#7FE6FF" : "#F07CFF") : "#FFB347";
          g.particles.push({ x: impact.x, y: impact.y, vx: Math.cos(a) * sp, vy: Math.sin(a) * sp - 60, life: 0, maxLife: 0.5 + Math.random() * 0.5, size: 2 + Math.random() * 2.5, color, kind: "spark", rot: 0, vr: 0, grav: 420 });
        }
      }
      g.shake = weapon === "catapult_boulder" ? 14 : 8;
      play("impact_stone");
      if (weapon === "arcane_fireball" || weapon === "dragon_strike") play("impact_fireball", 0.7);
      if (shot.lastStandTriggered && shot.lastStandTeam) {
        const t = shot.lastStandTeam;
        g.floats.push({ x: c0x(t), y: c0y(t) - 26, text: "LAST STAND! 1 HP", color: "#FFE08A", age: 0, big: true });
        g.floats.push({ x: c0x(t), y: c0y(t) + 2, text: "ARCANE MIST", color: "#D8CCFF", age: -0.35, big: true });
        g.banner = "LAST STAND! " + g.names[t] + " survives at 1 HP — Arcane Mist (2 rounds)";
        g.bannerT = 3;
        play("ui_ready", 0.9);
      }
    } else if (shot.miss === "dragon_block") {
      spawnBurst(g, impact.x, impact.y, "fire", 0.8);
      for (let i = 0; i < 18; i++) {
        const a = Math.random() * Math.PI * 2;
        const sp = 100 + Math.random() * 220;
        g.particles.push({ x: impact.x, y: impact.y, vx: Math.cos(a) * sp, vy: Math.sin(a) * sp, life: 0, maxLife: 0.5 + Math.random() * 0.4, size: 2 + Math.random() * 2, color: i % 2 ? "#FFE08A" : "#FF7A4A", kind: "spark", rot: 0, vr: 0, grav: 300 });
      }
      g.floats.push({ x: impact.x, y: impact.y - 40, text: "YOU HIT THE DRAGON!", color: "#FFD35A", age: 0, big: true });
      play("impact_stone");
      play("impact_fireball", 0.9);
      play("dragon_hit");
      const dp = dragonNow();
      g.dragonGone = true;
      g.retaliation = { shooter: shot.team, t: 0, fired: false, hit: false, fromX: dp.x, fromY: dp.y, hpBefore: g.hp[shot.team] };
    } else if (shot.miss === "barricade") {
      spawnBurst(g, impact.x, impact.y, "wood", 1.2);
      for (let k = 0; k < 10; k++) {
        const a = -Math.PI * (0.1 + Math.random() * 0.8);
        const sp = 140 + Math.random() * 220;
        g.particles.push({ x: impact.x, y: impact.y, vx: Math.cos(a) * sp * (Math.random() < 0.5 ? -1 : 1), vy: Math.sin(a) * sp, life: 0, maxLife: 0.9 + Math.random() * 0.5, size: 7 + Math.random() * 7, color: k % 3 === 0 ? "#C98A4B" : k % 3 === 1 ? "#A56B3C" : "#8A5530", kind: "debris", rot: Math.random() * 6, vr: (Math.random() - 0.5) * 16, grav: 760 });
      }
      g.floats.push({ x: impact.x, y: impact.y - 40, text: "BLOCKED!", color: "#FFD08A", age: 0, big: true });
      play("impact_stone", 0.9);
      g.shake = Math.max(g.shake, 5);
    } else if (river) {
      spawnBurst(g, impact.x, RIVER.surfaceY, "splash", 1);
      g.floats.push({ x: impact.x, y: RIVER.surfaceY - 24, text: "Splash", color: "#E6F6FF", age: 0, big: false });
      play("impact_splash", 0.9);
    } else if (shot.miss === "spikes") {
      spawnBurst(g, impact.x, impact.y, "wood", 0.9);
      g.floats.push({ x: impact.x, y: impact.y - 24, text: "Spikes", color: "#FFFFFF", age: 0, big: false });
      play("impact_stone", 0.5);
    } else if (shot.miss === "ground") {
      spawnBurst(g, impact.x, impact.y, "dirt", 0.9);
      g.floats.push({ x: impact.x, y: impact.y - 24, text: "Miss", color: "#FFFFFF", age: 0, big: false });
      play("impact_stone", 0.35);
    } else {
      g.floats.push({ x: Math.min(Math.max(impact.x, 60), WORLD_WIDTH - 60), y: Math.min(Math.max(impact.y, 40), 440), text: "Miss", color: "#FFFFFF", age: 0, big: false });
    }
    if (fl.afterWinner && !g.finale) {
      startVictoryFinale(fl.afterWinner, shot.hitPart === "core");
    }
    g.flight = null;
    g.phase = g.retaliation ? "retaliate" : "settle";
    g.phaseT = 0;
    g.follow = false;
    // Beat after every landing before the camera (or an effect showcase) moves on.
    g.camHold = POST_SHOT_S;
    g.impactAt = g.time;
    // Announcements queued during the flight wait the full post-shot beat from THIS landing.
    if (g.showQueue.length > 0 && !g.showcase) g.showDelay = Math.max(g.showDelay, POST_SHOT_S);
    g.camTarget = null;
    g.userPanned = false;
  };

  const retalTarget = (_g: Game, team: TeamId): Point => {
    const c = g.world.castles[team];
    return { x: c.keep.x + KEEP_W / 2 + (team === "A" ? 120 : -120), y: c.battlement.y - 90 };
  };

  const updateRetaliation = (dt: number): void => {
    const r = g.retaliation;
    if (!r) return;
    r.t += dt;
    if (!r.fired && r.t >= 1.3) {
      r.fired = true;
      const c = g.world.castles[r.shooter];
      const ix = c.keep.x + KEEP_W / 2;
      const iy = c.keep.y + 40;
      const fx = g.fx[r.shooter];
      fx.cracks += DRAGON_RETALIATION_DAMAGE / 40;
      fx.scorch.push({ x: ix, y: iy, r: 28 });
      g.floats.push({ x: ix, y: c.battlement.y - 34, text: "DRAGON RETALIATION! -" + DRAGON_RETALIATION_DAMAGE, color: "#FF7A4A", age: 0, big: true });
      g.bursts.push({ x: ix, y: iy, age: 0, life: 0.8, weapon: "dragon_strike", big: true });
      spawnBurst(g, ix, iy, "fire", 1.5);
      for (let i = 0; i < 26; i++) {
        const a = Math.random() * Math.PI * 2;
        const sp = 120 + Math.random() * 300;
        g.particles.push({ x: ix, y: iy, vx: Math.cos(a) * sp, vy: Math.sin(a) * sp - 60, life: 0, maxLife: 0.5 + Math.random() * 0.5, size: 2 + Math.random() * 3, color: i % 2 ? "#FFB347" : "#FF5A2A", kind: "spark", rot: 0, vr: 0, grav: 380 });
      }
      g.shake = 16;
      play("impact_fireball");
    }
    if (r.t >= 2.8) {
      g.retaliation = null;
      // The dragon's retaliation IS his departure: one clear beat before the next effect arrives.
      g.showDelay = Math.max(g.showDelay, BETWEEN_S);
      g.camHold = Math.max(g.camHold, 0.4);
      g.userPanned = false;
      g.banner = "The Dragon flies off — the sky is clear.";
      g.bannerT = 2.4;
      g.phase = "settle";
      g.phaseT = 0;
    }
  };

  /** Begin the EPIC Earthquake + Rapid Dragon Charge-Flight + Zoom Obliteration game-over cinematic (after a clean 2.0s KO beat). */
  const startVictoryFinale = (winner: TeamId, coreKo: boolean, preHpOverride?: number): void => {
    const loser = otherTeam(winner);
    const preHp = Math.max(1, preHpOverride ?? Math.max(g.hp[loser], Math.round(CASTLE_MAX_HP * 0.25)));
    g.finale = {
      winner,
      loser,
      coreKo,
      stage0Dur: 2.0,
      preHp,
      t: 0,
      quakeSfx: false,
      cameraCut: false,
      swoopSfx: false,
      chargeSfx: false,
      breathSfx: false,
      crackSfx: false,
      exploded: false,
      notified: false,
      zoom: 1.0,
      meteorTimer: 0,
      meteors: [],
      debris: [],
    };
    g.showcase = null;
    g.showQueue = [];
    onAnnounce(null);
    g.userPanned = false;
    g.panV = 0;
  };

  /**
   * Position & facing of the Victory Dragon at finale time `ft = fin.t - fin.stage0Dur`:
   *  - ft in [0.00, 1.75): rapid high-speed charge from map center straight toward the doomed castle while charging fire!
   *  - ft in [1.75, 2.05): apex hover lock-on above the castle as jaw plasma reaches supernova peak!
   *  - ft in [2.05, 3.65): full demolition firebreath obliteration!
   *  - ft >= 3.65: victory climb out over the exploding castle!
   */
  const finaleDragonPose = (fin: VictoryFinale): { x: number; y: number; dir: 1 | -1; tilt: number; alpha: number } => {
    const cs = g.world.castles[fin.loser];
    const cx = cs.keep.x + KEEP_W / 2;
    const hoverDir: 1 | -1 = fin.winner === "A" ? 1 : -1;
    const hoverX = cx - hoverDir * 72;
    const hoverY = Math.max(78, towerRoofY(cs) - TOWER_ROOF_H - 76);
    const startX = WORLD_WIDTH / 2 - hoverDir * 110;
    const startY = 210;
    const ft = fin.t - fin.stage0Dur;
    if (ft < 0) return { x: startX, y: startY, dir: hoverDir, tilt: 0, alpha: 0 };
    if (ft < 1.75) {
      // Aggressive accelerating-then-locking flight from valley center to castle perch.
      const u = ft / 1.75;
      const k = 1 - Math.pow(1 - u, 2.2);
      const x = startX + (hoverX - startX) * k;
      const arc = Math.sin(u * Math.PI) * 52;
      const swoopBob = Math.sin(ft * 11) * 7 * (1 - u * 0.6);
      const y = startY + (hoverY - startY) * k - arc + swoopBob;
      const tilt = (0.14 + (1 - u) * 0.14) * hoverDir;
      return { x, y, dir: hoverDir, tilt, alpha: Math.min(1, ft / 0.1) };
    }
    if (ft < 3.65) {
      const bob = Math.sin((ft - 1.75) * 6.5) * 5;
      const pitch = ft >= 2.05 ? 0.28 * hoverDir : 0.18 * hoverDir;
      return { x: hoverX + Math.sin((ft - 1.75) * 3.1) * 6, y: hoverY + bob, dir: hoverDir, tilt: pitch, alpha: 1 };
    }
    const k = Math.min(1, (ft - 3.65) / 1.85);
    const ek = k * k;
    return {
      x: hoverX + hoverDir * ek * 880,
      y: hoverY - ek * 480,
      dir: hoverDir,
      tilt: -0.28 * hoverDir,
      alpha: Math.max(0, 1 - Math.max(0, (k - 0.45) / 0.55)),
    };
  };

  const spawnCastleExplosion = (fin: VictoryFinale): void => {
    const cs = g.world.castles[fin.loser];
    const x0 = cs.keep.x;
    const cx = x0 + KEEP_W / 2;
    const base = cs.baseY;
    const topY = towerRoofY(cs) - TOWER_ROOF_H * 0.6;
    g.fx[fin.loser].rubbleT = 0;
    g.prevRubble[fin.loser] = true;
    g.explosionFlash = 1.0;
    g.shake = 34;
    play("castle_explode", 1.0);
    play("impact_crumble", 1.0);
    // 4 massive overlapping shockwave rings across the center keep and both towers.
    g.bursts.push({ x: cx, y: cs.keep.y + 18, age: 0, life: 1.05, weapon: "dragon_strike", big: true });
    g.bursts.push({ x: cs.backTowerX + TOWER_W / 2, y: cs.battlement.y, age: 0, life: 0.92, weapon: "coreflash", big: true });
    g.bursts.push({ x: cs.frontTowerX + TOWER_W / 2, y: cs.battlement.y, age: 0, life: 0.92, weapon: "catapult_boulder", big: true });
    g.bursts.push({ x: cx, y: towerRoofY(cs) + 12, age: 0, life: 0.85, weapon: "lightningflash", big: true });
    // 124 tumbling physics debris chunks blasting far across the valley with ground bounce!
    const stoneCols = ["#A6B8BC", "#8B9FA5", "#6F8289", "#BCCBD0"] as const;
    const roofCols = ["#C75A3A", "#AD4629", "#D96F4B"] as const;
    const woodCols = ["#A86E3D", "#85522A", "#C48850"] as const;
    for (let i = 0; i < 124; i++) {
      const kind: "stone" | "roof" | "timber" = i < 72 ? "stone" : i < 100 ? "roof" : "timber";
      const px = x0 + 6 + Math.random() * (KEEP_W - 12);
      const py =
        kind === "roof"
          ? topY + Math.random() * 44
          : base - 14 - Math.random() * (TOWER_H + 24);
      const rel = (px - cx) / (KEEP_W * 0.5);
      const vx = rel * (210 + Math.random() * 340) + (Math.random() - 0.5) * 290;
      const vy = -(320 + Math.random() * 470);
      const palette = kind === "stone" ? stoneCols : kind === "roof" ? roofCols : woodCols;
      const color = palette[i % palette.length] ?? "#9EB1B6";
      const w = kind === "timber" ? 15 + Math.random() * 16 : kind === "roof" ? 9 + Math.random() * 10 : 8 + Math.random() * 13;
      const h = kind === "timber" ? 4 + Math.random() * 3.5 : kind === "roof" ? 6 + Math.random() * 5.5 : 6 + Math.random() * 11;
      fin.debris.push({
        x: px,
        y: py,
        vx,
        vy,
        w,
        h,
        rot: Math.random() * Math.PI * 2,
        vr: (Math.random() - 0.5) * 18,
        color,
        kind,
        bounces: 0,
        life: 0,
        maxLife: 4.8 + Math.random() * 2.6,
      });
    }
    // 64 blazing sparks/embers + 32 billowing dark smoke plumes.
    for (let i = 0; i < 64; i++) {
      const a = -Math.PI * (0.06 + Math.random() * 0.88);
      const sp = 170 + Math.random() * 460;
      g.particles.push({
        x: cx + (Math.random() - 0.5) * KEEP_W * 0.9,
        y: base - 18 - Math.random() * 110,
        vx: Math.cos(a) * sp,
        vy: Math.sin(a) * sp - 80,
        life: 0,
        maxLife: 0.75 + Math.random() * 1.0,
        size: 2.4 + Math.random() * 3.8,
        color: i % 3 === 0 ? "#FFF2A6" : i % 3 === 1 ? "#FFB33B" : "#FF5826",
        kind: i % 2 === 0 ? "spark" : "ember",
        rot: 0,
        vr: 0,
        grav: 240,
      });
    }
    for (let i = 0; i < 32; i++) {
      g.particles.push({
        x: x0 + Math.random() * KEEP_W,
        y: base - 10 - Math.random() * 95,
        vx: (Math.random() - 0.5) * 120,
        vy: -65 - Math.random() * 105,
        life: 0,
        maxLife: 1.9 + Math.random() * 1.5,
        size: 18 + Math.random() * 20,
        color: i % 2 === 0 ? "rgba(44,36,34,0.72)" : "rgba(86,70,62,0.58)",
        kind: "smoke",
        rot: 0,
        vr: 0,
        grav: -16,
      });
    }
  };

  const updateFinale = (dt: number): void => {
    const fin = g.finale;
    if (!fin) return;
    fin.t += dt;
    const ft = fin.t - fin.stage0Dur;
    const cs = g.world.castles[fin.loser];
    const cx = cs.keep.x + KEEP_W / 2;

    // Silent mist cleanup only after the 0.45s smooth billow-out animation has reached 0 alpha.
    if (fin.t >= 0.5 && (g.mistShown.A || g.mistShown.B)) {
      g.mistShown.A = false;
      g.mistShown.B = false;
    }

    // Stage 0 (0..2.0s): clean KO hold, then seismic earthquake shake starting at 1.6s!
    if (ft < 0) {
      const targetZoom = 1.0 + Math.min(1, fin.t / 1.6) * 0.04;
      fin.zoom += (targetZoom - fin.zoom) * Math.min(1, dt * 4);
      if (fin.t >= 1.55) {
        if (!fin.quakeSfx) {
          fin.quakeSfx = true;
          play("earthquake_rumble", 1.0);
        }
        const qk = Math.min(1, (fin.t - 1.55) / 0.45);
        g.shake = Math.max(g.shake, 11 + qk * 16);
        if (Math.random() < dt * 42) {
          g.particles.push({
            x: cs.keep.x - 30 + Math.random() * (KEEP_W + 60),
            y: cs.baseY - 2,
            vx: (Math.random() - 0.5) * 90,
            vy: -35 - Math.random() * 75,
            life: 0,
            maxLife: 0.65 + Math.random() * 0.45,
            size: 7 + Math.random() * 9,
            color: "rgba(135,124,112,0.52)",
            kind: "smoke",
            rot: 0,
            vr: 0,
            grav: 45,
          });
        }
      }
    }

    if (ft >= 0) {
      const pose = finaleDragonPose(fin);
      const mouthX = pose.x + pose.dir * 74;
      const mouthY = pose.y - 11;

      // Instant dramatic whip-cut to map center where the charging dragon is already blasting toward the castle!
      if (!fin.cameraCut) {
        fin.cameraCut = true;
        g.cam = clampCam(pose.x + pose.dir * 90 - viewWidth() / 2);
        fin.zoom = 1.12;
      }

      // Stage 1 (ft 0.00..2.05s): Rapid valley flight + howling wind + jaw fire charging simultaneously!
      if (!fin.swoopSfx) {
        fin.swoopSfx = true;
        play("dragon_swoop_roar", 1.0);
        play("dragon_wind_rush", 1.0);
      }
      if (!fin.chargeSfx) {
        fin.chargeSfx = true;
        play("dragon_charge", 1.0);
      }

      // Smooth dynamic camera zoom: punches in tight as the dragon charges & obliterates, pulls back on the explosion!
      const targetZoom =
        ft < 1.75
          ? 1.12 + (ft / 1.75) * 0.1
          : ft < 2.05
            ? 1.22 + ((ft - 1.75) / 0.3) * 0.05
            : ft < 3.65
              ? 1.27
              : 1.06;
      fin.zoom += (targetZoom - fin.zoom) * Math.min(1, dt * (ft >= 3.65 ? 6.5 : 4.2));

      if (ft < 2.05) {
        const ck = ft / 2.05;
        g.shake = Math.max(g.shake, 7 + ck * 11);
        // High-speed wind & molten comet trail ripping behind the charging dragon.
        if (ft < 1.75) {
          for (let k = 0; k < 4; k++) {
            g.particles.push({
              x: pose.x - pose.dir * (28 + Math.random() * 44),
              y: pose.y + (Math.random() - 0.5) * 40,
              vx: -pose.dir * (240 + Math.random() * 220),
              vy: (Math.random() - 0.5) * 65,
              life: 0,
              maxLife: 0.35 + Math.random() * 0.28,
              size: k === 3 ? 8 + Math.random() * 8 : 3 + Math.random() * 3.5,
              color: k === 3 ? "rgba(215,232,255,0.34)" : k === 0 ? "#FFF0A8" : k === 1 ? "#FFA43B" : "#FF5A24",
              kind: k === 3 ? "smoke" : "ember",
              rot: 0,
              vr: 0,
              grav: -10,
            });
          }
        }
        // Inward-pulling fire plasma sparks sucked into the dragon's jaw while flying & hovering!
        if (Math.random() < dt * (26 + ck * 34)) {
          const ang = Math.random() * Math.PI * 2;
          const dist = 65 + Math.random() * 95;
          const sx = mouthX + Math.cos(ang) * dist;
          const sy = mouthY + Math.sin(ang) * dist;
          const sp = 180 + ck * 180;
          g.particles.push({
            x: sx,
            y: sy,
            vx: ((mouthX - sx) / dist) * sp,
            vy: ((mouthY - sy) / dist) * sp,
            life: 0,
            maxLife: Math.min(0.4, dist / sp),
            size: 2.2 + Math.random() * 2.8,
            color: Math.random() < 0.35 ? "#FFF6C4" : Math.random() < 0.7 ? "#FFB845" : "#FF6326",
            kind: "spark",
            rot: 0,
            vr: 0,
            grav: 0,
          });
        }
      }

      // Stage 2 (ft 2.05..3.65s): 1.6s colossal roaring demolition firebreath + hailing meteors + tower cracking!
      if (ft >= 2.05 && ft < 3.65) {
        if (!fin.breathSfx) {
          fin.breathSfx = true;
          play("dragon_firebreath", 1.0);
        }
        if (ft >= 2.85 && !fin.crackSfx) {
          fin.crackSfx = true;
          play("tower_crack", 1.0);
        }
        const bk = (ft - 2.05) / 1.6;
        g.shake = Math.max(g.shake, 13 + bk * 12);
        fin.meteorTimer -= dt;
        if (fin.meteorTimer <= 0) {
          fin.meteorTimer = 0.085;
          const tx = cs.keep.x + 12 + Math.random() * (KEEP_W - 24);
          const ty = cs.baseY - 22 - Math.random() * 96;
          const flightDur = 0.2 + Math.random() * 0.1;
          fin.meteors.push({
            x: mouthX,
            y: mouthY,
            vx: (tx - mouthX) / flightDur,
            vy: (ty - mouthY) / flightDur,
            r: 9 + Math.random() * 8,
            age: 0,
            targetY: ty,
            hit: false,
          });
        }
        // Continuous molten sparks spraying violently off the castle battlements under the beam.
        if (Math.random() < dt * 70) {
          g.particles.push({
            x: cx + (Math.random() - 0.5) * KEEP_W * 0.9,
            y: cs.battlement.y + Math.random() * 35,
            vx: (Math.random() - 0.5) * 320,
            vy: -110 - Math.random() * 220,
            life: 0,
            maxLife: 0.42 + Math.random() * 0.42,
            size: 2.4 + Math.random() * 3.4,
            color: Math.random() < 0.4 ? "#FFF3AD" : Math.random() < 0.75 ? "#FF9E38" : "#FF481F",
            kind: "ember",
            rot: 0,
            vr: 0,
            grav: 260,
          });
        }
      }

      // Stage 3 (ft >= 3.65s): Massive castle obliteration & collapse!
      if (ft >= 3.65 && !fin.exploded) {
        fin.exploded = true;
        spawnCastleExplosion(fin);
      }

      // Hand off to the Victory modal ~1.0s after the kaboom so the flying pieces & blazing ruins shine!
      if (ft >= 4.65 && !fin.notified) {
        fin.notified = true;
        notifyVictoryFinaleReady();
      }
    }

    // Update hailing firebreath meteors.
    for (const m of fin.meteors) {
      m.age += dt;
      m.x += m.vx * dt;
      m.y += m.vy * dt;
      if (!m.hit && m.y >= m.targetY) {
        m.hit = true;
        g.bursts.push({ x: m.x, y: m.y, age: 0, life: 0.42, weapon: "dragon_strike", big: false });
        spawnBurst(g, m.x, m.y, "fire", 0.75);
        g.fx[fin.loser].scorch.push({ x: Math.min(Math.max(m.x, cs.keep.x + 8), cs.keep.x + KEEP_W - 8), y: Math.min(Math.max(m.y, cs.battlement.y + 8), cs.keep.y + KEEP_H - 8), r: 20 });
      }
    }
    compact(fin.meteors, (m) => !m.hit && m.age < 1.2);

    // Update tumbling castle explosion debris with gravity + real terrain bounce!
    for (const d of fin.debris) {
      d.life += dt;
      d.vy += 780 * dt;
      d.x += d.vx * dt;
      d.y += d.vy * dt;
      d.rot += d.vr * dt;
      const groundY = g.world.getTerrainY(d.x) - d.h * 0.35;
      if (d.y >= groundY && d.vy > 0) {
        d.y = groundY;
        if (d.bounces < 2 && Math.abs(d.vy) > 65) {
          d.vy = -d.vy * 0.36;
          d.vx *= 0.62;
          d.vr *= 0.55;
          d.bounces++;
        } else {
          d.vy = 0;
          d.vx *= Math.max(0, 1 - dt * 8);
          d.vr *= Math.max(0, 1 - dt * 10);
        }
      }
    }
    compact(fin.debris, (d) => d.life < d.maxLife);
  };

  /** Pulls the authoritative view into the render model (every frame, before update). */
  const sync = (inp: ArenaFrameInput, localNow: number): void => {
    const s = inp.state;
    const anim = inp.animation;
    if (s.map.seed !== g.seed || g.world.config !== s.map) {
      if (s.map.seed !== g.seed) {
        g.fx = { A: newFx(), B: newFx() };
        g.particles = [];
        g.floats = [];
        g.bursts = [];
        g.lightningBolts = [];
        g.lightningFlash = 0;
        g.coreKoFlash = 0;
        g.explosionFlash = 0;
        g.finale = null;
        g.wasPlaying = s.phase === "playing";
        g.poppedBubbles.clear();
        g.retaliation = null;
      // The dragon's retaliation IS his departure: one clear beat before the next effect arrives.
      g.showDelay = Math.max(g.showDelay, BETWEEN_S);
        g.flight = null;
        g.camFocusedTurn = 0;
        g.camTarget = s.turn ? shooterCam(s.turn.team) : null;
      }
      g.world = buildWorld(s.map);
      g.seed = s.map.seed;
    }
    if (s.phase === "playing") {
      g.wasPlaying = true;
      if (g.finale) g.finale = null;
    } else if (s.phase === "lobby") {
      g.wasPlaying = false;
      g.finale = null;
    }
    CASTLE_MAX_HP = s.castles.A.maxHp;
    g.names = { ...inp.names };
    g.myTeam = inp.myTeam;
    fogViewRef.current = inp.myTeam;

    // New authoritative shot to replay.
    if (anim && anim.shot.firedAt !== g.firedAt) {
      if (g.flight) resolveImpact();
      g.firedAt = anim.shot.firedAt;
      startFlight(anim.shot, s, anim.after.phase === "finished" ? anim.after.winner : null);
    }
    if (g.flight) {
      const startedAt = anim && anim.shot.firedAt === g.flight.shot.firedAt ? anim.startedAtLocal : null;
      if (startedAt === null) g.flightT = g.flight.frames.length;
      else g.flightT = Math.max(0, ((localNow - startedAt) / 1000) * 60);
    }

    // Hazards + weather (pre-shot values until the animation settles).
    const ev = s.worldEvent;
    g.tornadoLeft = ev.kind !== "none" ? roundsLeft(ev.turnsLeft) : 0;
    if (ev.kind === "tornado") VORTEX = { cx: ev.vortex.x, topY: ev.vortex.topY, bottomY: ev.vortex.bottomY, r: ev.vortex.radius };
    if (ev.kind === "dragon") {
      SKY_DRAGON = { x: ev.dragon.x, y: ev.dragon.y, rx: ev.dragon.radius * 1.2, ry: ev.dragon.radius * 0.77, radius: ev.dragon.radius };
      g.dragonDef = ev.dragon;
    }
    const w = s.skyWeather;
    g.weatherLeft = w.kind === "clear" ? 0 : roundsLeft(w.turnsLeft);
    if (w.kind === "lightning_storm") {
      g.lightningBubbles = [...w.bubbles];
    } else if (g.weather !== "lightning") {
      g.lightningBubbles = [];
      g.poppedBubbles.clear();
    }
    for (const t of ["A", "B"] as const) g.mistLeft[t] = s.arcaneMist[t].activeTurnsLeft > 0 ? roundsLeft(s.arcaneMist[t].activeTurnsLeft) : 0;
    // Patrol clock: during a replay the shot's own dragon clock (identical on every client), otherwise server time.
    const serverNowMs = localNow + inp.serverOffsetMs;
    const startMs = s.startedAt ?? s.createdAt;
    if (g.flight && g.flight.shot.dragonClockMs !== undefined) g.dragonClockMs = g.flight.shot.dragonClockMs + (g.flightT / 60) * 1000;
    else g.dragonClockMs = Math.max(0, serverNowMs - startMs);

    // Departures and arrivals get a center-stage showcase (all clients alike): departures first, then arrivals.
    // A reconnecting client joining mid-match does not replay them; the opening effect of a match does play.
    const view: EffectView = { worldEvent: s.worldEvent, skyWeather: s.skyWeather, arcaneMist: s.arcaneMist };
    const canAnnounce = s.phase === "playing" && (g.synced || (s.turn?.number ?? 0) <= 1);
    const prevView = g.effView ?? (canAnnounce ? { worldEvent: { kind: "none" as const }, skyWeather: { kind: "clear" as const }, arcaneMist: { A: { activeTurnsLeft: 0 }, B: { activeTurnsLeft: 0 } } } : view);
    // Match start: the constant wind is announced first (then the opening effect, then the camera goes to the shooter).
    const windOpening = canAnnounce && !g.windAnnounced && (s.turn?.number ?? 0) <= 1 && s.turn !== null && (s.turn.wind !== 0 || s.turn.windY !== 0);
    if (windOpening) {
      g.windAnnounced = true;
      if (!g.showcase && g.showQueue.length === 0) g.showDelay = 0.1;
      g.showQueue.push({ kind: "wind", mode: "in", team: null });
    }
    if (canAnnounce) {
      // The dragon already left in his retaliation: no separate departure beat.
      const all = announcementItems(prevView, view);
      if (g.dragonGone && all.some((i) => i.kind === "dragon" && i.mode === "out")) applyDisplay("dragon", null, false);
      const items = all.filter((i) => !(g.dragonGone && i.kind === "dragon" && i.mode === "out"));
      // Safety net: Arcane Mist is NEVER drawn (or removed) without its own announcement.
      if (g.synced && !g.flight) {
        const projected: Record<TeamId, boolean> = { ...g.mistShown };
        for (const it of [...(g.showcase ? [g.showcase] : []), ...g.showQueue, ...items]) if (it.kind === "mist" && it.team) projected[it.team] = it.mode === "in";
        items.push(...reconcileMist(projected, view, []));
      }
      if (items.length > 0 && !g.showcase && g.showQueue.length === 0) {
        // A state change seen while the shot is still landing waits the full post-shot beat from that landing.
        g.showDelay = g.flight ? POST_SHOT_S : Math.max(0.4, POST_SHOT_S - (g.time - g.impactAt));
      }
      g.showQueue.push(...items);
    }
    g.dragonGone = false;
    g.effView = view;
    // Nothing playing or queued: the drawn world simply follows the state.
    if (!g.showcase && g.showQueue.length === 0) {
      g.worldEvent = ev.kind;
      g.weather =
        w.kind === "blood_moon" ? "bloodmoon"
        : w.kind === "dark_moon" ? "darkmoon"
        : w.kind === "heavy_storm" ? "storm"
        : w.kind === "lightning_storm" ? "lightning"
        : "none";
      // Mist only ever changes through its announcement; a reconnecting client simply shows the current state.
      // Never snap mist during the KO finale so it smoothly animates/billows out instead of popping off.
      if (!canAnnounce && !g.finale) for (const t of ["A", "B"] as const) g.mistShown[t] = s.arcaneMist[t].activeTurnsLeft > 0;
    }
    g.hazards = { vortex: g.worldEvent === "tornado", skyDragon: g.worldEvent === "dragon" && !g.retaliation };
    if (s.phase === "playing") g.synced = true;
    g.skipTurns = { ...s.skipTurns };
    g.barricadeIntact = { ...s.barricadeIntact };
    g.shotBase = { map: s.map, hazards: hazardsOf(s.worldEvent), skyWeather: s.skyWeather, barricades: s.barricadeIntact };

    // HP: pre-shot until the impact frame, then post-shot; dragon retaliation lands when the fireball does.
    g.hp = { A: s.castles.A.hp, B: s.castles.B.hp };
    if (anim && !g.flight && anim.shot.firedAt === g.firedAt) {
      g.hp = { A: anim.after.castles.A.hp, B: anim.after.castles.B.hp };
      g.barricadeIntact = { ...anim.after.barricadeIntact };
    }
    const r = g.retaliation;
    if (r && !r.fired) g.hp[r.shooter] = Math.max(g.hp[r.shooter], Math.min(r.hpBefore, g.hp[r.shooter] + DRAGON_RETALIATION_DAMAGE));

    // Turn + aim.
    const turn = s.turn;
    if (turn) {
      if (turn.number !== g.turnNumber) {
        g.turnNumber = turn.number;
        g.active = turn.team;
        g.userPanned = false;
        g.panV = 0;
        if (!g.flight) g.camHold = Math.max(g.camHold, 0.2);
        if (!anim && inp.myTeam === turn.team && s.phase === "playing") play("ui_tick", 0.8);
      }
      g.active = turn.team;
      g.turnStartsAtLocal = turn.startedAt - inp.serverOffsetMs;
      g.wind = turn.wind;
      g.windY = turn.windY;
    }
    if (inp.myTeam) {
      g.weapons[inp.myTeam] = inp.myWeapon;
      if (!g.flight || g.flightShooter !== inp.myTeam) g.aim[inp.myTeam] = { angleDeg: inp.myAim.angleDeg, power: inp.myAim.power, dir: 1 };
    }
    // Remote live aim: the active shooter is someone else (an enemy OR a teammate). Target only; `update` eases the
    // displayed posture toward it every frame so ~5 Hz network updates look like smooth 60 fps motion.
    // Arcane Mist: never show an enemy's live weapon/aim while their castle is hidden (server also withholds it).
    const mistHides = turn !== null && inp.myTeam !== null && turn.team !== inp.myTeam && g.mistLeft[turn.team] > 0;
    const showRemote = Boolean(inp.remoteAim && turn && s.phase === "playing" && !g.flight && !mistHides);
    const key = turn ? turn.number + ":" + turn.shooterId : "";
    if (showRemote && inp.remoteAim && turn) {
      if (!remoteShown || remoteKey !== key) remoteShown = { angleDeg: inp.remoteAim.angleDeg, power: inp.remoteAim.power };
      remoteKey = key;
      remoteTarget = { angleDeg: inp.remoteAim.angleDeg, power: inp.remoteAim.power };
      remoteTeam = turn.team;
      g.weapons[turn.team] = inp.remoteAim.weapon;
      g.aim[turn.team] = { angleDeg: remoteShown.angleDeg, power: remoteShown.power, dir: 1 };
    } else {
      remoteShown = null;
      remoteTarget = null;
      remoteKey = key;
    }
    g.remoteAiming = showRemote;
    g.myTurn = inp.myTurn;
    g.aimCancel = inp.aimCancel;
    g.dragging = inp.dragging;
    g.dragOrigin = inp.dragOriginScreen ? screenToWorld(inp.dragOriginScreen) : null;
    g.dragPoint = inp.dragPointScreen ? screenToWorld(inp.dragPointScreen) : null;

    // Phase.
    if (s.phase === "finished" && s.winner && g.wasPlaying && !g.finale && !g.flight && !g.retaliation) {
      startVictoryFinale(s.winner, s.lastShot?.hitPart === "core", Math.max(1, Math.round(CASTLE_MAX_HP * 0.25)));
    }
    if (s.phase === "finished" && !g.flight && !g.retaliation) g.phase = "over";
    else if (g.flight) g.phase = "flight";
    else if (g.retaliation) g.phase = "retaliate";
    else if (g.phase === "settle" && g.phaseT < 0.9) g.phase = "settle";
    else g.phase = s.phase === "playing" ? "aim" : "over";
    g.winner = s.winner;
    const serverNow = localNow + inp.serverOffsetMs;
    g.matchTime = s.startedAt ? ((s.finishedAt ?? serverNow) - s.startedAt) / 1000 : 0;

    // Ambient loops follow the live sky.
    gameAudio().setAmbient({ rain: s.phase === "playing" && g.weather === "storm", wind: s.phase === "playing" && g.worldEvent === "tornado" });
  };

  const update = (dt: number): void => {
    g.time += dt;
    if (g.showcase) {
      g.showcase.t += dt;
      if (g.showcase.t >= g.showcase.dur) endShowcase();
    } else if (g.showQueue.length > 0 && !g.flight && !g.retaliation) {
      g.showDelay -= dt;
      const next = g.showDelay <= 0 ? g.showQueue.shift() : undefined;
      if (next) startShowcase(next);
    } else if (g.showDelay > 0 && !g.flight && !g.retaliation) {
      // A leftover beat with nothing queued still has to run out (it holds the aim gate meanwhile).
      g.showDelay = Math.max(0, g.showDelay - dt);
    }
    if (g.showcase) g.panV = 0;
    if (g.panV !== 0) {
      const m = stepPanMomentum(g.panV, dt);
      g.panV = m.v;
      if (m.dx !== 0) {
        const { h } = sizeRef.current;
        const base = g.camTarget ?? g.cam;
        const next = clampCam(base + m.dx / (h / WORLD_HEIGHT));
        if (next === base) g.panV = 0;
        g.camTarget = next;
      }
    }
    if (g.remoteAiming && remoteShown && remoteTarget && !g.flight) {
      const k = smoothFactor(dt);
      remoteShown = { angleDeg: lerp(remoteShown.angleDeg, remoteTarget.angleDeg, k), power: lerp(remoteShown.power, remoteTarget.power, k) };
      g.aim[remoteTeam] = { angleDeg: remoteShown.angleDeg, power: remoteShown.power, dir: 1 };
    }
    g.phaseT += dt;
    if (g.messageT > 0) g.messageT -= dt;
    if (g.bannerT > 0) g.bannerT -= dt;
    g.shake = Math.max(0, g.shake - dt * 30);
    g.lightningFlash = Math.max(0, g.lightningFlash - dt * 5.2);
    g.coreKoFlash = Math.max(0, g.coreKoFlash - dt * 2.8);
    g.explosionFlash = Math.max(0, g.explosionFlash - dt * 2.1);
    for (const bolt of g.lightningBolts) bolt.age += dt;
    compact(g.lightningBolts, (b) => b.age < b.dur);
    for (const [bIdx, pb] of g.poppedBubbles) {
      pb.age += dt;
      if (pb.age >= 1.45) g.poppedBubbles.delete(bIdx);
    }
    for (const team of ["A", "B"] as const) {
      const tgt = crewTargets(g.weapons[team]);
      const cp = g.crewD[team];
      const k = Math.min(1, dt * 7);
      cp.mage += (tgt.mage - cp.mage) * k;
      cp.knight += (tgt.knight - cp.knight) * k;
      cp.ranger += (tgt.ranger - cp.ranger) * k;
    }
    g.recoil.A = Math.max(0, g.recoil.A - dt * 2.6);
    g.recoil.B = Math.max(0, g.recoil.B - dt * 2.6);
    g.dragonX += dt * 46;
    if (g.dragonX > WORLD_WIDTH + 120) g.dragonX = -120;

    if (g.retaliation) updateRetaliation(dt);
    if (g.finale) updateFinale(dt);

    if (g.flight) {
      const frames = g.flight.frames;
      const idx = Math.floor(g.flightT);
      const f = frames[Math.min(idx, frames.length - 1)];
      if (f && g.flightWeapon === "arcane_fireball") {
        g.particles.push({ x: f.x - f.vx * 0.01, y: f.y - f.vy * 0.01, vx: (Math.random() - 0.5) * 30, vy: (Math.random() - 0.5) * 30 - 10, life: 0, maxLife: 0.5 + Math.random() * 0.3, size: 3 + Math.random() * 3, color: Math.random() < 0.5 ? "#FFB13B" : "#F25C2A", kind: "ember", rot: 0, vr: 0, grav: -30 });
      }
      const sw = f?.depth !== undefined;
      const ll = f?.lightningLevel ?? 0;
      if (f && (idx % 2 === 0 || sw)) {
        const last = g.trail[g.trail.length - 1];
        if (!last || last.x !== f.x || last.y !== f.y) g.trail.push({ x: f.x, y: f.y, sw, ...(ll > 0 ? { ll } : {}) });
        if (g.trail.length > 40) g.trail.shift();
      }
      while (g.lightningEventIdx < g.flight.lightningEvents.length) {
        const ev = g.flight.lightningEvents[g.lightningEventIdx];
        if (!ev || idx < ev.step) break;
        g.lightningEventIdx++;
        triggerLightningStrike(ev);
      }
      // Electrified after threading sky lightning bubbles: shed crisp electric cyan/white/gold sparks every frame.
      if (f && ll >= 1) {
        const nSparks = 2 + Math.min(2, ll);
        for (let k = 0; k < nSparks; k++) {
          const a = Math.random() * Math.PI * 2;
          const sp = 50 + Math.random() * (110 + ll * 25);
          const col = k === 0 ? "#FFFFFF" : k === 1 ? "#6FF5FF" : ll >= 2 ? "#FFE680" : "#58B8FF";
          g.particles.push({
            x: f.x - f.vx * 0.012 + (Math.random() - 0.5) * 8,
            y: f.y - f.vy * 0.012 + (Math.random() - 0.5) * 8,
            vx: Math.cos(a) * sp - f.vx * 0.14,
            vy: Math.sin(a) * sp - f.vy * 0.14,
            life: 0,
            maxLife: 0.24 + Math.random() * 0.28,
            size: 1.3 + Math.random() * 2.1,
            color: col,
            kind: "spark",
            rot: 0,
            vr: 0,
            grav: 40,
          });
        }
      }
      const hit = g.flight.vortexHits.find((h) => h <= idx && h > g.vortexSfxIdx);
      if (hit !== undefined) {
        g.vortexSfxIdx = hit;
        play("vortex_hit");
      }
      // Supercharged after the tornado: crackling arcane speed sparks shed behind the projectile.
      if (f && g.flight.ejectIdx >= 0 && idx >= g.flight.ejectIdx) {
        for (let k = 0; k < 2; k++) {
          const a = Math.random() * Math.PI * 2;
          const sp = 40 + Math.random() * 90;
          g.particles.push({ x: f.x - f.vx * 0.012, y: f.y - f.vy * 0.012, vx: Math.cos(a) * sp - f.vx * 0.12, vy: Math.sin(a) * sp - f.vy * 0.12, life: 0, maxLife: 0.25 + Math.random() * 0.3, size: 1.2 + Math.random() * 1.8, color: Math.random() < 0.5 ? "#8FF7FF" : "#FFE38A", kind: "spark", rot: 0, vr: 0, grav: 0 });
        }
      }
      if (g.flight.ejectIdx >= 0 && idx >= g.flight.ejectIdx && g.ejectSfxIdx < g.flight.ejectIdx) {
        g.ejectSfxIdx = g.flight.ejectIdx;
        play("vortex_eject", 0.9);
      }
      if (idx >= frames.length - 1) resolveImpact();
    }
    if (g.camHold > 0 && !g.flight && !g.retaliation && !g.showcase && g.showQueue.length === 0) {
      g.camHold = Math.max(0, g.camHold - dt);
      if (g.camHold === 0 && !g.retaliation) {
        g.trail = [];
        // Never park the camera on a wall of opaque enemy mist: show your own castle instead.
        const hidden = g.myTeam !== null && g.active !== g.myTeam && g.mistLeft[g.active] > 0;
        if (g.phase !== "over" && !g.userPanned) {
          g.camTarget = shooterCam(hidden && g.myTeam ? g.myTeam : g.active);
          g.camFocusedTurn = g.turnNumber;
        }
      }
    }
    if (
      !g.flight &&
      !g.retaliation &&
      !g.showcase &&
      g.showQueue.length === 0 &&
      g.showDelay <= 0 &&
      g.camHold <= 0 &&
      g.phase !== "over" &&
      g.turnNumber > 0 &&
      g.camFocusedTurn !== g.turnNumber
    ) {
      g.camFocusedTurn = g.turnNumber;
      g.userPanned = false;
      g.panV = 0;
      g.trail = [];
      const hidden = g.myTeam !== null && g.active !== g.myTeam && g.mistLeft[g.active] > 0;
      g.camTarget = shooterCam(hidden && g.myTeam ? g.myTeam : g.active);
    }

    for (const team of ["A", "B"] as const) {
      const vhp = visualHp(team);
      if (vhp <= 0) g.fx[team].rubbleT += dt;
      const stage = damageStage(vhp);
      if (stage === "smoking") {
        const c = g.world.castles[team];
        if (Math.random() < dt * 11) {
          const px = c.keep.x + 14 + Math.random() * (KEEP_W - 28);
          const py = c.baseY - 35 - Math.random() * (TOWER_H - 35);
          g.particles.push({ x: px, y: py, vx: (Math.random() - 0.5) * 14, vy: -24 - Math.random() * 24, life: 0, maxLife: 1.6 + Math.random() * 0.9, size: 8 + Math.random() * 8, color: "rgba(92,88,84,0.42)", kind: "smoke", rot: 0, vr: 0, grav: -7 });
        }
      } else if (stage === "burning" || stage === "rubble") {
        const c = g.world.castles[team];
        if (Math.random() < dt * 26) {
          const px = c.keep.x + 10 + Math.random() * (KEEP_W - 20);
          g.particles.push({ x: px, y: c.keep.y + KEEP_H - Math.random() * 40, vx: (Math.random() - 0.5) * 16, vy: -30 - Math.random() * 30, life: 0, maxLife: 1.8 + Math.random(), size: 10 + Math.random() * 10, color: "rgba(70,64,60,0.5)", kind: "smoke", rot: 0, vr: 0, grav: -8 });
        }
        if (Math.random() < dt * 18) {
          const px = c.keep.x + 10 + Math.random() * (KEEP_W - 20);
          g.particles.push({ x: px, y: c.keep.y + KEEP_H - Math.random() * 30, vx: (Math.random() - 0.5) * 30, vy: -50 - Math.random() * 40, life: 0, maxLife: 0.8 + Math.random() * 0.5, size: 2 + Math.random() * 2.5, color: Math.random() < 0.5 ? "#FFC04A" : "#F26A2A", kind: "ember", rot: 0, vr: 0, grav: -20 });
        }
      }
    }
    if (g.prevRubble.A !== (g.hp.A <= 0) || g.prevRubble.B !== (g.hp.B <= 0)) {
      for (const team of ["A", "B"] as const) {
        const now = g.hp[team] <= 0;
        if (g.finale && g.finale.loser === team && !g.finale.exploded) continue;
        if (now && !g.prevRubble[team]) {
          g.fx[team].rubbleT = 0;
          play("impact_crumble");
          g.shake = 20;
          const c = g.world.castles[team];
          spawnBurst(g, c.keep.x + KEEP_W / 2, c.keep.y + KEEP_H - 20, "stone", 1.6);
        }
        g.prevRubble[team] = now;
      }
    }

    for (const p of g.particles) {
      p.life += dt;
      p.vy += p.grav * dt;
      p.x += p.vx * dt;
      p.y += p.vy * dt;
      p.rot += p.vr * dt;
      if (p.kind === "smoke") p.size += dt * 8;
    }
    // In-place compaction (no per-frame array allocations) + a hard particle cap for heavy scenes.
    compact(g.particles, (p) => p.life < p.maxLife && p.y < WORLD_HEIGHT + 40);
    if (g.particles.length > MAX_PARTICLES) g.particles.splice(0, g.particles.length - MAX_PARTICLES);
    for (const b of g.bursts) b.age += dt;
    compact(g.bursts, (b) => b.age < b.life);
    for (const f of g.floats) f.age += dt;
    compact(g.floats, (f) => f.age < (f.dur ?? 1.8));

    // camera
    if (g.follow && g.flight) {
      const frames = g.flight.frames;
      const f = frames[Math.min(Math.floor(g.flightT), frames.length - 1)];
      if (f) {
        const target = clampCam(f.x - viewWidth() / 2);
        g.cam += (target - g.cam) * Math.min(1, dt * 4);
      }
    } else if (g.finale) {
      const fin = g.finale;
      const ft = fin.t - fin.stage0Dur;
      const cs = g.world.castles[fin.loser];
      if (ft >= 0 && ft < 1.75) {
        // Track the rapidly charging dragon across the valley straight toward the doomed castle!
        const pose = finaleDragonPose(fin);
        const target = clampCam(pose.x + pose.dir * 130 - viewWidth() / 2);
        g.cam += (target - g.cam) * Math.min(1, dt * 8.5);
      } else {
        const target = clampCam(cs.keep.x + KEEP_W / 2 - viewWidth() / 2);
        g.cam += (target - g.cam) * Math.min(1, dt * (ft < 0 ? 4.5 : 6.0));
      }
    } else if (g.showcase) {
      const target = clampCam(WORLD_WIDTH / 2 - viewWidth() / 2);
      g.cam += (target - g.cam) * Math.min(1, dt * 5.5);
    } else if (g.retaliation) {
      const c0 = g.world.castles[g.retaliation.shooter];
      const target = clampCam(c0.keep.x + KEEP_W / 2 - viewWidth() / 2);
      g.cam += (target - g.cam) * Math.min(1, dt * 2.2);
    } else if (g.camTarget !== null) {
      g.cam += (g.camTarget - g.cam) * Math.min(1, dt * 5);
      if (Math.abs(g.camTarget - g.cam) < 0.5) {
        g.cam = g.camTarget;
        g.camTarget = null;
      }
    }
    g.cam = clampCam(g.cam);
  };

  // ── rendering ──
  // ── offscreen static layer caches ──
  // Screen-space sky: gradient + moon/halo + weather tint. Rebuilt when size or sky weather changes.
  let skyCache: HTMLCanvasElement | null = null;
  let skyKey = "";
  // World-space layer: distant hills (drawn without parallax), terrain polygon, trees and fences.
  let worldCache: HTMLCanvasElement | null = null;
  let worldKey = "";
  let hillsCache: HTMLCanvasElement | null = null;
  let hillsKey = "";
  const WORLD_PAD = 420;
  const drawImageWorld = (c: Ctx, img: HTMLCanvasElement): void => {
    c.drawImage(img, -WORLD_PAD, 0, WORLD_WIDTH + WORLD_PAD * 2, WORLD_HEIGHT);
  };

  const ensureCaches = (g: Game): void => {
    const { w, h, dpr } = sizeRef.current;
    const sk = [w, h, dpr].join("|");
    if (!skyCache || sk !== skyKey) {
      skyCache = skyCache ?? document.createElement("canvas");
      skyCache.width = Math.max(1, Math.round(w * dpr));
      skyCache.height = Math.max(1, Math.round(h * dpr));
      const sc = skyCache.getContext("2d");
      if (sc) {
        sc.setTransform(dpr, 0, 0, dpr, 0, 0);
        const sky = sc.createLinearGradient(0, 0, 0, h);
        sky.addColorStop(0, "#0E1230");
        sky.addColorStop(0.45, "#232A55");
        sky.addColorStop(0.8, "#3E4470");
        sky.addColorStop(1, "#6A5A78");
        sc.fillStyle = sky;
        sc.fillRect(0, 0, w, h);
      }
      skyKey = sk;
    }
    const scale = h / WORLD_HEIGHT;
    const px = scale * dpr;
    const hk = px.toFixed(4);
    if (!hillsCache || hk !== hillsKey) {
      hillsCache = hillsCache ?? document.createElement("canvas");
      hillsCache.width = Math.max(1, Math.ceil((WORLD_WIDTH + WORLD_PAD * 2) * px));
      hillsCache.height = Math.max(1, Math.ceil(WORLD_HEIGHT * px));
      const hc = hillsCache.getContext("2d");
      if (hc) {
        hc.setTransform(px, 0, 0, px, WORLD_PAD * px, 0);
        drawBackdrop(hc, g, false);
      }
      hillsKey = hk;
    }
    const atlasReady = castleImg.current ? (castleImg.current.complete ? 1 : 0) : 0;
    const wk = [g.seed, px.toFixed(4), atlasReady].join("|");
    if (!worldCache || wk !== worldKey) {
      worldCache = worldCache ?? document.createElement("canvas");
      const ww = WORLD_WIDTH + WORLD_PAD * 2;
      worldCache.width = Math.max(1, Math.ceil(ww * px));
      worldCache.height = Math.max(1, Math.ceil(WORLD_HEIGHT * px));
      const wc = worldCache.getContext("2d");
      if (wc) {
        wc.setTransform(px, 0, 0, px, WORLD_PAD * px, 0);
        wc.imageSmoothingEnabled = true;
        wc.imageSmoothingQuality = "high";
        drawTerrain(wc, g, "static");
        drawProps(wc, g, "static");
      }
      worldKey = wk;
    }
  };

  const render = (c: Ctx, g: Game): void => {
    const { w, h, dpr } = sizeRef.current;
    const scale = h / WORLD_HEIGHT;
    c.setTransform(dpr, 0, 0, dpr, 0, 0);
    c.imageSmoothingEnabled = true;
    c.imageSmoothingQuality = "high";
    ensureCaches(g);
    if (skyCache) c.drawImage(skyCache, 0, 0, w, h);
    else drawSky(c, w, h, g);
    drawSkyLive(c, w, h, g);
    // Weather tint + moon + ambient storm sky lightning are drawn live behind hills & castles.
    drawWeatherTint(c, w, h, g);
    drawAmbientSkyLightning(c, w, h, g);
    c.save();
    const sx = g.shake > 0 ? (Math.random() - 0.5) * g.shake : 0;
    const sy = g.shake > 0 ? (Math.random() - 0.5) * g.shake : 0;
    const zoom = g.finale ? g.finale.zoom : 1;
    if (zoom > 1.001) {
      const vwRaw = w / scale;
      c.translate(w / 2 + sx, h * 0.46 + sy);
      c.scale(scale * zoom, scale * zoom);
      c.translate(-(g.cam + vwRaw / 2), -WORLD_HEIGHT * 0.46);
    } else {
      c.translate(sx, sy);
      c.scale(scale, scale);
      c.translate(-g.cam, 0);
    }
    if (hillsCache) {
      const ww = WORLD_WIDTH + WORLD_PAD * 2;
      c.save();
      c.translate(g.cam * 0.35, 0);
      c.drawImage(hillsCache, -WORLD_PAD, 0, ww, WORLD_HEIGHT);
      c.restore();
    } else {
      drawBackdrop(c, g);
    }
    if (!worldCache) drawTerrain(c, g, "static");
    drawTerrain(c, g, "live");
    drawRiver(c, g);
    if (worldCache) drawImageWorld(c, worldCache);
    else drawProps(c, g, "static");
    drawProps(c, g, "live");
    // Harmless background dragon (hidden while the River Dragon patrols, swoops in, or during Victory Dragon finale).
    if (!g.hazards.skyDragon && !g.retaliation && !g.finale) drawDragon(c, g.dragonX, 92 + Math.sin(g.time * 1.3) * 10, g.time, 1);
    drawHazards(c, g);
    for (const team of ["A", "B"] as const) drawCastle(c, g, team);
    for (const team of ["A", "B"] as const) drawCastleDamage(c, g, team);
    for (const team of ["A", "B"] as const) drawCrew(c, g, team);
    drawSpikes(c);
    drawTwilightTint(c, g);
    drawLightPools(c, g);
    drawParticles(c, g, "back");
    if (g.weather === "bloodmoon") drawGravityCue(c, g, -1);
    else if (g.weather === "darkmoon") drawGravityCue(c, g, 1);
    else if (g.weather === "lightning") drawLightningBubbles(c, g);
    drawWindGusts(c, g);
    drawAimCue(c, g);
    if (g.aimCancel) {
      c.save();
      c.globalAlpha = 0.22;
      drawTrajectoryPreview(c, g);
      c.restore();
    } else drawTrajectoryPreview(c, g);
    // Arcane Mist sits above every world element (terrain, props, spikes, barricades, castles, crew, glows)
    // so nothing on the ground can poke through; only trails, projectiles, impact FX, floats and HUD draw over it.
    drawArcaneMist(c, g);
    drawTrail(c, g);
    drawProjectile(c, g);
    drawLightningBolts(c, g);
    drawFinaleDebris(c, g);
    drawVictoryFinale(c, g);
    drawParticles(c, g, "front");
    drawBursts(c, g);
    for (const team of ["A", "B"] as const) if (!(g.mistShown[team] && (fogViewRef.current ?? g.active) !== team)) drawHpBar(c, g, team);
    drawFloats(c, g);
    c.restore();
    drawAtmosphere(c, g, w, h);
    drawVignette(c, w, h);
    drawShowcaseFx(c, g, w, h);
    if (g.lightningFlash > 0.005) {
      c.save();
      c.fillStyle = "rgba(210,248,255," + (g.lightningFlash * 0.3).toFixed(3) + ")";
      c.fillRect(0, 0, w, h);
      c.restore();
    }
    if (g.coreKoFlash > 0.005) {
      c.save();
      c.fillStyle = "rgba(255,210,95," + (g.coreKoFlash * 0.34).toFixed(3) + ")";
      c.fillRect(0, 0, w, h);
      c.restore();
    }
    if (g.explosionFlash > 0.005) {
      c.save();
      c.fillStyle = "rgba(255,236,180," + (g.explosionFlash * 0.56).toFixed(3) + ")";
      c.fillRect(0, 0, w, h);
      c.restore();
    }
    drawHazardBadges(c, g, w);
  };

  /**
   * Gravity cue across the battlefield: Blood Moon (dir = -1) sends crimson chevrons + embers drifting UP (low gravity);
   * Dark Moon (dir = +1) sends violet chevrons + heavy embers falling DOWN (heavy gravity). During the arrival showcase
   * a bold column of big pulsing chevrons fills the center sky so the effect reads instantly.
   */
  /**
   * Match-start wind showcase: translucent gust streaks with curling tails sweep across the center sky along the exact
   * 2D wind vector (cos θ, sin θ), plus a big direction arrow in the middle of the screen.
   */
  const drawWindGusts = (c: Ctx, g: Game): void => {
    const boost = showcaseBoost("wind");
    if (boost <= 0.001) return;
    const mag = Math.hypot(g.wind, g.windY);
    if (mag < 1e-6) return;
    const ux = g.wind / mag;
    const uy = g.windY / mag;
    const px = -uy;
    const py = ux;
    const vw = viewWidth();
    const cx = g.cam + vw / 2;
    const cy = 230;
    const span = Math.max(vw, 700);
    c.save();
    c.lineCap = "round";
    c.lineJoin = "round";
    for (let i = 0; i < 26; i++) {
      const lane = (hash01(i * 7 + 3) - 0.5) * 360;
      const speed = 260 + hash01(i * 11 + 1) * 220;
      const len = 90 + hash01(i * 5 + 9) * 110;
      const along = ((g.time * speed + hash01(i * 3 + 2) * span) % (span + len)) - span / 2 - len / 2;
      const hx = cx + ux * along + px * lane;
      const hy = cy + uy * along + py * lane;
      const tx = hx - ux * len;
      const ty = hy - uy * len;
      const wob = Math.sin(g.time * 3 + i) * 10;
      const fade = 1 - Math.min(1, Math.abs(along) / (span / 2));
      const a = 0.5 * boost * fade;
      if (a <= 0.01) continue;
      const grad = c.createLinearGradient(tx, ty, hx, hy);
      grad.addColorStop(0, "rgba(200,228,255,0)");
      grad.addColorStop(1, "rgba(220,238,255," + a.toFixed(3) + ")");
      c.strokeStyle = grad;
      c.lineWidth = 2.2 + hash01(i) * 1.6;
      c.beginPath();
      c.moveTo(tx, ty);
      c.quadraticCurveTo((tx + hx) / 2 + px * wob, (ty + hy) / 2 + py * wob, hx, hy);
      // Curl at the head of every third gust.
      if (i % 3 === 0) {
        const r = 12 + hash01(i * 13) * 8;
        const ang0 = Math.atan2(uy, ux) - Math.PI / 2;
        for (let k = 0; k <= 14; k++) {
          const th = ang0 + (k / 14) * Math.PI * 1.6;
          const rr = r * (1 - k / 22);
          c.lineTo(hx + ux * r * 0.2 + Math.cos(th) * rr - Math.cos(ang0) * r, hy + uy * r * 0.2 + Math.sin(th) * rr - Math.sin(ang0) * r);
        }
      }
      c.stroke();
    }
    // Hero direction arrow in the middle of the sky.
    const pulse = 1 + Math.sin(g.time * 5) * 0.05;
    const L = 150 * pulse;
    c.translate(cx, cy);
    c.rotate(Math.atan2(uy, ux));
    c.globalAlpha = 0.9 * boost;
    c.shadowColor = "rgba(150,200,255,0.8)";
    c.shadowBlur = 18;
    c.strokeStyle = "rgba(225,240,255,0.95)";
    c.lineWidth = 7;
    c.beginPath();
    c.moveTo(-L / 2, 0);
    c.lineTo(L / 2, 0);
    c.moveTo(L / 2 - 30, -24);
    c.lineTo(L / 2 + 2, 0);
    c.lineTo(L / 2 - 30, 24);
    c.stroke();
    c.restore();
  };

  const drawGravityCue = (c: Ctx, g: Game, dir: 1 | -1): void => {
    const kind: AnnounceKind = dir < 0 ? "blood_moon" : "dark_moon";
    const vis = effectVis(kind);
    if (vis <= 0.001) return;
    const boost = showcaseBoost(kind);
    const vw = viewWidth();
    const rgb = dir < 0 ? "255,118,104" : "176,150,255";
    const ember = dir < 0 ? "255,152,118" : "150,120,255";
    c.save();
    c.lineCap = "round";
    c.lineJoin = "round";
    for (let i = 0; i < 44; i++) {
      const x = hash01(i * 13 + 5) * WORLD_WIDTH + Math.sin(g.time * 0.6 + i) * 6;
      if (x < g.cam - 30 || x > g.cam + vw + 30) continue;
      // Anti-gravity rises briskly upward; heavy gravity pulls sharply downward.
      const period = (dir < 0 ? 4.2 : 3.2) + hash01(i * 7 + 2) * 2.6;
      const ph = (g.time / period + hash01(i * 3 + 11)) % 1;
      const y = dir < 0 ? WORLD_HEIGHT * 0.9 - ph * WORLD_HEIGHT * 0.8 : WORLD_HEIGHT * 0.06 + ph * WORLD_HEIGHT * 0.8;
      const a = Math.sin(ph * Math.PI) * (dir < 0 ? 0.62 : 0.55) * (1 + 0.8 * boost) * vis;
      if (i % 3 === 0) {
        if (dir < 0) {
          // Subtle upward lift streak behind rising anti-gravity motes.
          c.strokeStyle = "rgba(" + ember + "," + Math.min(0.45, a * 0.65).toFixed(3) + ")";
          c.lineWidth = 1.5;
          c.beginPath();
          c.moveTo(x, y);
          c.lineTo(x, y + 14 + hash01(i * 11) * 10);
          c.stroke();
        }
        c.fillStyle = "rgba(" + ember + "," + Math.min(0.85, a * 1.35).toFixed(3) + ")";
        c.beginPath();
        c.arc(x, y, (dir < 0 ? 2.0 : 2.4) + hash01(i) * 1.6, 0, Math.PI * 2);
        c.fill();
        continue;
      }
      const sz = 7.5 + hash01(i * 5 + 1) * 6;
      c.strokeStyle = "rgba(" + rgb + "," + Math.min(0.85, a).toFixed(3) + ")";
      c.lineWidth = 2.5;
      c.beginPath();
      c.moveTo(x - sz, y - dir * sz * 0.6);
      c.lineTo(x, y + dir * sz * 0.3);
      c.lineTo(x + sz, y - dir * sz * 0.6);
      c.stroke();
    }
    if (boost > 0) {
      // Hero column: bold chevrons marching in the gravity direction over the river.
      const cx = RIVER_CENTER_X;
      for (const ox of [-170, 0, 170]) {
        for (let k = 0; k < 3; k++) {
          const ph = (g.time * 0.95 + k / 3) % 1;
          const y = dir < 0 ? 390 - ph * 230 : 150 + ph * 220;
          const a = Math.sin(ph * Math.PI) * boost * vis;
          const sz = ox === 0 ? 34 : 24;
          c.strokeStyle = "rgba(" + rgb + "," + (0.95 * a).toFixed(3) + ")";
          c.lineWidth = ox === 0 ? 7 : 5;
          c.beginPath();
          c.moveTo(cx + ox - sz, y - dir * sz * 0.55);
          c.lineTo(cx + ox, y + dir * sz * 0.35);
          c.lineTo(cx + ox + sz, y - dir * sz * 0.55);
          c.stroke();
        }
      }
    }
    c.restore();
  };

  /**
   * Ongoing ambient background sky lightning whenever Lightning Storm is active (drawn BEHIND hills & castles):
   * dark electric-indigo storm clouds + periodic distant forked lightning bolts + subtle cloud sheet-lightning glow.
   */
  const drawAmbientSkyLightning = (c: Ctx, w: number, h: number, g: Game): void => {
    if (g.weather !== "lightning") return;
    const vis = effectVis("lightning_storm");
    if (vis <= 0.001) return;
    const boost = showcaseBoost("lightning_storm");
    const k = h / WORLD_HEIGHT;

    c.save();
    c.globalAlpha = vis;

    // 1. Dark stormy electric-indigo cloud deck across the upper sky.
    const cloudSpots: readonly [number, number, number][] = [
      [80, 44, 1.35],
      [340, 28, 1.15],
      [620, 52, 1.45],
      [920, 32, 1.25],
      [1220, 48, 1.4],
      [1520, 34, 1.2],
      [1820, 50, 1.35],
    ];
    const span = w + 520;
    for (let i = 0; i < cloudSpots.length; i++) {
      const [bx, by, sc] = cloudSpots[i]!;
      const x = (((bx + g.time * (11 + (i % 3) * 3) - g.cam * 0.12 * k) % span) + span) % span - 260;
      const y = (by / WORLD_HEIGHT) * h;
      const s = k * sc;
      c.fillStyle = i % 2 === 0 ? "rgba(18, 24, 58, 0.72)" : "rgba(25, 33, 74, 0.62)";
      c.beginPath();
      c.ellipse(x, y, 78 * s, 26 * s, 0, 0, Math.PI * 2);
      c.ellipse(x + 48 * s, y - 12 * s, 54 * s, 24 * s, 0, 0, Math.PI * 2);
      c.ellipse(x - 46 * s, y - 8 * s, 50 * s, 22 * s, 0, 0, Math.PI * 2);
      c.fill();
    }

    // 2. Periodic distant forked sky lightning + synchronized sheet-lightning cloud glow behind the hills.
    const channels: readonly [number, number, number][] = [
      [2.45, 0.35, 0.18],
      [3.35, 1.7, 0.54],
      [4.15, 2.85, 0.82],
    ];
    c.lineCap = "round";
    c.lineJoin = "round";
    for (let ch = 0; ch < channels.length; ch++) {
      const [period, offset, baseX] = channels[ch]!;
      const tShift = g.time + offset;
      const cycle = Math.floor(tShift / period);
      const localT = tShift % period;
      const dur = 0.34;
      if (localT >= dur) continue;
      // Double-pulse natural lightning flicker envelope.
      const env =
        localT < 0.08
          ? 0.95
          : localT < 0.13
            ? 0.32
            : localT < 0.22
              ? 0.82 * (1 - (localT - 0.13) / 0.14)
              : Math.max(0, 0.45 * (1 - (localT - 0.22) / (dur - 0.22)));
      const a = Math.min(1, env * (0.78 + 0.28 * boost));
      if (a <= 0.02) continue;

      const seed = cycle * 97 + ch * 311 + 19;
      const jitterX = (hash01(seed + 1) - 0.5) * 0.26;
      const bx = (((baseX + jitterX) * w - g.cam * 0.06 * k) % w + w) % w;
      const topY = h * (0.04 + hash01(seed + 2) * 0.06);
      const botY = h * (0.46 + hash01(seed + 3) * 0.22);

      // Cloud-illumination sheet lightning around the bolt origin.
      c.save();
      c.globalCompositeOperation = "lighter";
      const sheetR = Math.max(w, h) * 0.34;
      const sheet = c.createRadialGradient(bx, topY + h * 0.03, 4, bx, topY + h * 0.03, sheetR);
      sheet.addColorStop(0, "rgba(180, 232, 255, " + (0.34 * a).toFixed(3) + ")");
      sheet.addColorStop(0.4, "rgba(110, 180, 255, " + (0.14 * a).toFixed(3) + ")");
      sheet.addColorStop(1, "rgba(70, 130, 255, 0)");
      c.fillStyle = sheet;
      c.fillRect(0, 0, w, h * 0.72);

      // Build main jagged distant bolt + 2 forks.
      const segs = 8;
      const pts: Point[] = [{ x: bx, y: topY }];
      let curX = bx;
      const drift = (hash01(seed + 4) - 0.5) * w * 0.07;
      for (let s = 1; s <= segs; s++) {
        const u = s / segs;
        const jag = (hash01(seed + 10 + s) - 0.5) * 34 * k;
        curX = bx + drift * u + jag;
        pts.push({ x: curX, y: topY + (botY - topY) * u });
      }
      const strokePath = (path: readonly Point[], lw: number, style: string): void => {
        c.strokeStyle = style;
        c.lineWidth = lw;
        c.beginPath();
        for (let i = 0; i < path.length; i++) {
          const p = path[i]!;
          if (i === 0) c.moveTo(p.x, p.y);
          else c.lineTo(p.x, p.y);
        }
        c.stroke();
      };
      strokePath(pts, 6.5 * k, "rgba(85, 190, 255, " + (0.32 * a).toFixed(3) + ")");
      strokePath(pts, 2.4 * k, "rgba(180, 235, 255, " + (0.72 * a).toFixed(3) + ")");
      strokePath(pts, 1.15 * k, "rgba(255, 252, 232, " + (0.92 * a).toFixed(3) + ")");

      for (let fk = 0; fk < 2; fk++) {
        const branchIdx = fk === 0 ? 3 : 5;
        const origin = pts[branchIdx];
        if (!origin) continue;
        const fDir = (hash01(seed + 40 + fk) < 0.5 ? -1 : 1) * (fk === 0 ? 1 : -1);
        const fPts: Point[] = [origin];
        let fx = origin.x;
        let fy = origin.y;
        for (let s = 1; s <= 4; s++) {
          fx += fDir * (10 + hash01(seed + 50 + fk * 7 + s) * 18) * k;
          fy += (16 + hash01(seed + 70 + fk * 7 + s) * 20) * k;
          fPts.push({ x: fx, y: fy });
        }
        strokePath(fPts, 3.6 * k, "rgba(85, 190, 255, " + (0.25 * a).toFixed(3) + ")");
        strokePath(fPts, 1.2 * k, "rgba(220, 245, 255, " + (0.7 * a).toFixed(3) + ")");
      }
      c.restore();
    }

    c.restore();
  };

  /**
   * Floating sky lightning bubbles during Lightning Storm:
   * bright white-yellow plasma core + outer aura with live animated white & electric-blue crackling electricity arcs,
   * orbiting spark motes, and an expanding shockwave ring when popped by a passing projectile.
   */
  const drawLightningBubbles = (c: Ctx, g: Game): void => {
    if (g.lightningBubbles.length === 0) return;
    const vis = effectVis("lightning_storm");
    if (vis <= 0.001) return;
    const boost = showcaseBoost("lightning_storm");
    const vw = viewWidth();
    const tick = Math.floor(g.time * 18);

    c.save();
    c.lineCap = "round";
    c.lineJoin = "round";

    for (let bi = 0; bi < g.lightningBubbles.length; bi++) {
      const b = g.lightningBubbles[bi]!;
      const x = b.x;
      if (x < g.cam - 120 || x > g.cam + vw + 120) continue;
      const y = b.y + Math.sin(g.time * 2.2 + bi * 1.9) * 3;
      const pb = g.poppedBubbles.get(bi);
      const chargeVis = pb ? Math.min(1, Math.max(0.24, (pb.age - 0.14) / 1.26)) : 1;
      const alpha = vis * chargeVis;
      const pulse = 0.94 + 0.06 * Math.sin(g.time * 5.2 + bi * 2.3);
      const r = b.radius * (0.35 + 0.65 * vis) * (1 + 0.08 * boost);

      // Popped shockwave ring + radial electric burst.
      if (pb && pb.age < 0.55) {
        const pk = pb.age / 0.55;
        const ease = 1 - Math.pow(1 - pk, 3);
        const pFade = 1 - pk;
        c.save();
        c.globalCompositeOperation = "lighter";
        c.strokeStyle = "rgba(110, 235, 255, " + (0.9 * pFade).toFixed(3) + ")";
        c.lineWidth = 4.5 * pFade + 1;
        c.beginPath();
        c.arc(x, y, b.radius * (1 + ease * 1.85), 0, Math.PI * 2);
        c.stroke();
        c.strokeStyle = "rgba(255, 244, 175, " + (0.85 * pFade).toFixed(3) + ")";
        c.lineWidth = 2.5 * pFade + 0.6;
        c.beginPath();
        c.arc(x, y, b.radius * (0.85 + ease * 1.35), 0, Math.PI * 2);
        c.stroke();
        for (let sp = 0; sp < 8; sp++) {
          const ang = (sp / 8) * Math.PI * 2 + bi * 0.4;
          const r0 = b.radius * (0.9 + ease * 0.6);
          const r1 = b.radius * (1.2 + ease * 1.7);
          c.strokeStyle = sp % 2 === 0 ? "rgba(255,252,210," + (0.85 * pFade).toFixed(3) + ")" : "rgba(95,215,255," + (0.85 * pFade).toFixed(3) + ")";
          c.lineWidth = 2 * pFade + 0.5;
          c.beginPath();
          c.moveTo(x + Math.cos(ang) * r0, y + Math.sin(ang) * r0);
          c.lineTo(x + Math.cos(ang + 0.12) * ((r0 + r1) * 0.5), y + Math.sin(ang + 0.12) * ((r0 + r1) * 0.5));
          c.lineTo(x + Math.cos(ang) * r1, y + Math.sin(ang) * r1);
          c.stroke();
        }
        c.restore();
      }

      // 1. Outer electric-blue halo + bright white-yellow plasma aura.
      c.save();
      c.globalCompositeOperation = "lighter";
      softGlow(c, x, y, r * 2.35 * pulse, "70,190,255", 0.36 * alpha * (1 + 0.35 * boost));
      softGlow(c, x, y, r * 1.55 * pulse, "255,244,170", 0.56 * alpha * (1 + 0.25 * boost));
      c.restore();

      // 2. White-yellow glowing sphere body + glassy ionized rim.
      c.save();
      c.globalAlpha = alpha;
      const body = c.createRadialGradient(x - r * 0.15, y - r * 0.18, r * 0.08, x, y, r);
      body.addColorStop(0, "rgba(255, 255, 255, 0.96)");
      body.addColorStop(0.35, "rgba(255, 248, 192, 0.86)");
      body.addColorStop(0.68, "rgba(255, 226, 110, 0.52)");
      body.addColorStop(0.88, "rgba(115, 212, 255, 0.38)");
      body.addColorStop(1, "rgba(65, 175, 255, 0.14)");
      c.fillStyle = body;
      c.beginPath();
      c.arc(x, y, r, 0, Math.PI * 2);
      c.fill();

      // Outer electric-blue rim bloom + crisp white-cyan glass border.
      c.strokeStyle = "rgba(85, 200, 255, 0.55)";
      c.lineWidth = 3.8;
      c.beginPath();
      c.arc(x, y, r, 0, Math.PI * 2);
      c.stroke();
      c.strokeStyle = "rgba(240, 252, 255, 0.92)";
      c.lineWidth = 1.6;
      c.beginPath();
      c.arc(x, y, r, 0, Math.PI * 2);
      c.stroke();

      // Crisp inner highlight crescent.
      c.strokeStyle = "rgba(255, 255, 255, 0.82)";
      c.lineWidth = 2.1;
      c.beginPath();
      c.arc(x, y, r * 0.78, -Math.PI * 0.84, -Math.PI * 0.34);
      c.stroke();

      // 3. Live crackling white & electric-blue electricity arcs inside & wrapping around the orb!
      c.globalCompositeOperation = "lighter";
      const seedBase = tick * 53 + bi * 197;
      // 3 internal jagged arcs snapping across the sphere.
      for (let arc = 0; arc < 3; arc++) {
        const s0 = seedBase + arc * 29;
        const a0 = hash01(s0) * Math.PI * 2;
        const a1 = a0 + Math.PI * (0.7 + hash01(s0 + 1) * 0.65);
        const x0 = x + Math.cos(a0) * r * 0.86;
        const y0 = y + Math.sin(a0) * r * 0.86;
        const x1 = x + Math.cos(a1) * r * 0.86;
        const y1 = y + Math.sin(a1) * r * 0.86;
        const segs = 5;
        const pts: Point[] = [{ x: x0, y: y0 }];
        const nx = -(y1 - y0);
        const ny = x1 - x0;
        const nLen = Math.hypot(nx, ny) || 1;
        for (let s = 1; s < segs; s++) {
          const u = s / segs;
          const off = (hash01(s0 + 5 + s) - 0.5) * r * 0.56;
          pts.push({ x: x0 + (x1 - x0) * u + (nx / nLen) * off, y: y0 + (y1 - y0) * u + (ny / nLen) * off });
        }
        pts.push({ x: x1, y: y1 });

        c.strokeStyle = "rgba(65, 195, 255, 0.88)";
        c.lineWidth = 3.2;
        c.beginPath();
        pts.forEach((p, idx) => (idx === 0 ? c.moveTo(p.x, p.y) : c.lineTo(p.x, p.y)));
        c.stroke();

        c.strokeStyle = "rgba(255, 255, 255, 0.98)";
        c.lineWidth = 1.3;
        c.stroke();
      }

      // 2 orbiting live electric-blue/white surface arcs hugging & crackling around the rim.
      for (let ring = 0; ring < 2; ring++) {
        const s1 = seedBase + 113 + ring * 41;
        const startA = g.time * (ring === 0 ? 3.8 : -3.1) + bi * 1.4 + ring * Math.PI;
        const spanA = 1.35 + hash01(s1) * 0.7;
        const segs = 6;
        const pts: Point[] = [];
        for (let s = 0; s <= segs; s++) {
          const ang = startA + (s / segs) * spanA;
          const rad = r * (0.98 + hash01(s1 + 3 + s) * 0.28);
          pts.push({ x: x + Math.cos(ang) * rad, y: y + Math.sin(ang) * rad });
        }
        c.strokeStyle = "rgba(75, 205, 255, 0.82)";
        c.lineWidth = 2.8;
        c.beginPath();
        pts.forEach((p, idx) => (idx === 0 ? c.moveTo(p.x, p.y) : c.lineTo(p.x, p.y)));
        c.stroke();
        c.strokeStyle = "rgba(255, 255, 255, 0.96)";
        c.lineWidth = 1.1;
        c.stroke();
      }

      // 4 tiny orbiting blue-white spark motes.
      for (let m = 0; m < 4; m++) {
        const ang = g.time * (2.6 + m * 0.45) * (m % 2 === 0 ? 1 : -1) + bi * 1.7 + m * 1.57;
        const rad = r * (1.14 + 0.16 * Math.sin(g.time * 6 + m * 2 + bi));
        const mx = x + Math.cos(ang) * rad;
        const my = y + Math.sin(ang) * rad;
        c.fillStyle = m % 2 === 0 ? "#FFFFFF" : "#70E4FF";
        c.beginPath();
        c.arc(mx, my, m % 2 === 0 ? 2.0 : 1.6, 0, Math.PI * 2);
        c.fill();
      }
      c.restore();
    }
    c.restore();
  };

  /**
   * Dramatic real-time sky-to-projectile lightning bolts triggered the exact frame a projectile threads a bubble
   * (or strikes a castle while supercharged).
   */
  const drawLightningBolts = (c: Ctx, g: Game): void => {
    if (g.lightningBolts.length === 0) return;
    c.save();
    c.globalCompositeOperation = "lighter";
    c.lineCap = "round";
    c.lineJoin = "round";
    for (const bolt of g.lightningBolts) {
      const k = bolt.age / bolt.dur;
      const flicker = k < 0.18 ? 1 : (1 - k) * (0.55 + 0.45 * Math.abs(Math.sin(bolt.age * 78 + bolt.seed)));
      const a = Math.max(0, Math.min(1, flicker));
      if (a <= 0.02) continue;
      const jitTick = Math.floor(bolt.age * 24);
      const sBase = bolt.seed + jitTick * 17;
      const topX = bolt.x + (hash01(bolt.seed + 3) - 0.5) * 44;
      const topY = -18;
      const segs = 11;
      const pts: Point[] = [{ x: topX, y: topY }];
      for (let s = 1; s < segs; s++) {
        const u = s / segs;
        const env = Math.sin(u * Math.PI);
        const jag = (hash01(sBase + s * 7) - 0.5) * (54 + bolt.level * 12) * env;
        pts.push({ x: topX + (bolt.x - topX) * u + jag, y: topY + (bolt.y - topY) * u });
      }
      pts.push({ x: bolt.x, y: bolt.y });

      const strokePoly = (path: readonly Point[], lw: number, style: string): void => {
        c.strokeStyle = style;
        c.lineWidth = lw;
        c.beginPath();
        for (let i = 0; i < path.length; i++) {
          const p = path[i]!;
          if (i === 0) c.moveTo(p.x, p.y);
          else c.lineTo(p.x, p.y);
        }
        c.stroke();
      };

      // Main bolt: wide cyan bloom -> vivid #6FF5FF mid -> bright white/gold inner core.
      strokePoly(pts, 16 + bolt.level * 4, "rgba(75, 205, 255, " + (0.34 * a).toFixed(3) + ")");
      strokePoly(pts, 6 + bolt.level * 1.5, "rgba(111, 245, 255, " + (0.88 * a).toFixed(3) + ")");
      strokePoly(pts, 2.6 + bolt.level * 0.6, bolt.level >= 2 ? "rgba(255, 248, 200, " + a.toFixed(3) + ")" : "rgba(255, 255, 255, " + a.toFixed(3) + ")");

      // 2-3 jagged forks branching from upper/mid vertices.
      const forkCount = bolt.level >= 2 ? 3 : 2;
      for (let fk = 0; fk < forkCount; fk++) {
        const anchorIdx = Math.min(pts.length - 2, 3 + fk * 2);
        const anchor = pts[anchorIdx];
        if (!anchor) continue;
        const dir = fk % 2 === 0 ? -1 : 1;
        const fPts: Point[] = [anchor];
        let fx = anchor.x;
        let fy = anchor.y;
        for (let s = 1; s <= 4; s++) {
          fx += dir * (12 + hash01(sBase + 80 + fk * 11 + s) * 24);
          fy += 16 + hash01(sBase + 120 + fk * 11 + s) * 22;
          fPts.push({ x: fx, y: fy });
        }
        strokePoly(fPts, 7.5, "rgba(80, 210, 255, " + (0.28 * a).toFixed(3) + ")");
        strokePoly(fPts, 2.8, "rgba(130, 245, 255, " + (0.78 * a).toFixed(3) + ")");
        strokePoly(fPts, 1.3, "rgba(255, 255, 255, " + (0.92 * a).toFixed(3) + ")");
      }

      // Impact halo right around the projectile.
      const haloR = (38 + bolt.level * 12) * (0.85 + 0.25 * (1 - k));
      softGlow(c, bolt.x, bolt.y, haloR * 1.4, "111,245,255", 0.72 * a);
      softGlow(c, bolt.x, bolt.y, haloR * 0.75, "255,250,210", 0.85 * a);
    }
    c.restore();
  };

  /** Your turn: a pulsing gold ring on the active perch shows where to grab to aim; while aiming, the cancel ring. */
  const drawAimCue = (c: Ctx, g: Game): void => {
    const team = g.myTeam;
    // Downtime (flight, beats, announcements, camera glides, before the turn clock): no ring, no cancel badge.
    if (!team || !aimReady()) return;
    const px = sizeRef.current.h / WORLD_HEIGHT;
    const u = 1 / px; // world units per screen px
    if (g.dragging && g.dragOrigin) {
      // ✕ cancel badge on the grab point, visible the whole time you aim; release inside it = no shot.
      const o = g.dragOrigin;
      const on = g.aimCancel;
      const r = AIM_CANCEL_RADIUS_PX * u * (on ? 1.08 : 1);
      c.save();
      // Pull band: a thin line from the hub to the finger.
      const pt = g.dragPoint;
      if (pt && !on) {
        const dx = pt.x - o.x;
        const dy = pt.y - o.y;
        const len = Math.hypot(dx, dy);
        if (len > r + 2 * u) {
          c.strokeStyle = "rgba(255,255,255,0.38)";
          c.lineWidth = 1.5 * u;
          c.lineCap = "round";
          c.beginPath();
          c.moveTo(o.x + (dx / len) * (r + 7 * u), o.y + (dy / len) * (r + 7 * u));
          c.lineTo(pt.x, pt.y);
          c.stroke();
          c.fillStyle = "rgba(255,255,255,0.9)";
          c.beginPath();
          c.arc(pt.x, pt.y, 4 * u, 0, Math.PI * 2);
          c.fill();
        }
      }
      c.beginPath();
      c.arc(o.x, o.y, r + 3 * u, 0, Math.PI * 2);
      c.fillStyle = on ? "rgba(238,90,74,0.22)" : "rgba(0,0,0,0.16)";
      c.fill();
      c.beginPath();
      c.arc(o.x, o.y, r, 0, Math.PI * 2);
      c.fillStyle = on ? "rgba(214,64,52,0.92)" : "rgba(14,18,32,0.66)";
      c.fill();
      c.lineWidth = 1.25 * u;
      c.strokeStyle = on ? "rgba(255,220,214,0.95)" : "rgba(255,255,255,0.32)";
      c.stroke();
      if (!on && g.myTeam) {
        // Power ring around the hub: warm sweep proportional to power, with quarter ticks.
        const pw = g.aim[g.myTeam].power;
        const rr0 = r + 5 * u;
        const a0 = -Math.PI / 2;
        c.lineCap = "round";
        c.lineWidth = 3 * u;
        c.strokeStyle = "rgba(10,14,28,0.5)";
        c.beginPath();
        c.arc(o.x, o.y, rr0, 0, Math.PI * 2);
        c.stroke();
        c.strokeStyle = pw > 0.9 ? "rgba(255,170,90,0.98)" : "rgba(255,224,160,0.96)";
        c.beginPath();
        c.arc(o.x, o.y, rr0, a0, a0 + Math.PI * 2 * Math.max(0.02, pw));
        c.stroke();
      }
      const k = r * 0.3;
      c.lineWidth = 2.4 * u;
      c.lineCap = "round";
      c.strokeStyle = on ? "#FFFFFF" : "rgba(255,255,255,0.86)";
      c.beginPath();
      c.moveTo(o.x - k, o.y - k);
      c.lineTo(o.x + k, o.y + k);
      c.moveTo(o.x + k, o.y - k);
      c.lineTo(o.x - k, o.y + k);
      c.stroke();
      if (on) {
        c.font = "600 " + 12 * u + "px -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif";
        c.textAlign = "center";
        c.textBaseline = "top";
        c.fillStyle = "rgba(255,236,232,0.95)";
        c.fillText("Cancel", o.x, o.y + r + 7 * u);
      }
      c.restore();
      return;
    }
    if (g.dragging) return;
    const m = muzzleOf(team, g.weapons[team]);
    const t = g.time;
    const base = AIM_RING_PX * u;
    c.save();
    c.globalCompositeOperation = "lighter";
    glowPool(c, m.x, m.y, base * 1.9, "rgba(242,179,61,0.26)", "rgba(242,179,61,0)");
    c.restore();
    c.save();
    // ripple
    const ph = (t / 1.5) % 1;
    c.strokeStyle = "rgba(255,214,130," + (0.55 * (1 - ph)).toFixed(3) + ")";
    c.lineWidth = 1.5 * u;
    c.beginPath();
    c.arc(m.x, m.y, base * (1 + ph * 0.9), 0, Math.PI * 2);
    c.stroke();
    // crisp ring
    c.strokeStyle = "rgba(255,226,160,0.95)";
    c.lineWidth = 2.2 * u;
    c.beginPath();
    c.arc(m.x, m.y, base * (0.92 + 0.06 * Math.sin(t * 3.2)), 0, Math.PI * 2);
    c.stroke();
    c.fillStyle = "rgba(255,240,200,0.95)";
    c.beginPath();
    c.arc(m.x, m.y, 2.6 * u, 0, Math.PI * 2);
    c.fill();
    // Pull-back hint: a small chevron behind the ring (drag AWAY from the enemy to aim) + a tiny label under it.
    const face = g.world.castles[team].direction;
    const hx = m.x - face * (base + 12 * u + Math.sin(t * 3.2) * 3 * u);
    c.strokeStyle = "rgba(255,226,160,0.9)";
    c.lineWidth = 2 * u;
    c.lineCap = "round";
    c.lineJoin = "round";
    c.beginPath();
    c.moveTo(hx + face * 5 * u, m.y - 6 * u);
    c.lineTo(hx - face * 1 * u, m.y);
    c.lineTo(hx + face * 5 * u, m.y + 6 * u);
    c.stroke();
    c.font = "600 " + 11 * u + "px -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif";
    c.textAlign = "center";
    c.textBaseline = "top";
    c.fillStyle = "rgba(10,14,28,0.55)";
    c.fillText("Drag to aim", m.x, m.y + base + 7.5 * u);
    c.fillStyle = "rgba(255,236,200,0.95)";
    c.fillText("Drag to aim", m.x, m.y + base + 6.5 * u);
    c.restore();
  };

  /** Screen-space accents for the announcement: Blood Moon crimson glow, storm lightning flash. */
  const drawShowcaseFx = (c: Ctx, g: Game, w: number, h: number): void => {
    const sc = g.showcase;
    if (!sc || sc.mode !== "in") return;
    const t = sc.t;
    if (sc.kind === "blood_moon" || sc.kind === "dark_moon") {
      const a = 0.32 * Math.sin(Math.PI * Math.min(1, t / 1.5));
      if (a <= 0) return;
      const grd = c.createRadialGradient(w * 0.5, -h * 0.1, 0, w * 0.5, -h * 0.1, Math.max(w, h) * 0.95);
      grd.addColorStop(0, (sc.kind === "blood_moon" ? "rgba(255,60,50," : "rgba(120,80,255,") + a.toFixed(3) + ")");
      grd.addColorStop(1, sc.kind === "blood_moon" ? "rgba(120,0,20,0)" : "rgba(30,10,90,0)");
      c.fillStyle = grd;
      c.fillRect(0, 0, w, h);
    } else if (sc.kind === "heavy_storm") {
      const flash = (t0: number, d: number, peak: number): number => (t >= t0 && t < t0 + d ? peak * (1 - (t - t0) / d) : 0);
      const a = flash(0.12, 0.22, 0.55) + flash(0.42, 0.12, 0.35);
      if (a <= 0) return;
      c.fillStyle = "rgba(220,235,255," + a.toFixed(3) + ")";
      c.fillRect(0, 0, w, h);
    } else if (sc.kind === "lightning_storm") {
      const flash = (t0: number, d: number, peak: number): number => (t >= t0 && t < t0 + d ? peak * (1 - (t - t0) / d) : 0);
      const a = flash(0.08, 0.18, 0.42) + flash(0.32, 0.14, 0.28);
      if (a <= 0) return;
      c.fillStyle = "rgba(185,242,255," + a.toFixed(3) + ")";
      c.fillRect(0, 0, w, h);
    }
  };

  const drawHazardBadges = (c: Ctx, g: Game, w: number): void => {
    c.save();
    c.font = "600 12px -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif";
    c.textBaseline = "middle";
    c.textAlign = "center";
    let y = 54;
    const badge = (text: string, bg: string, fg: string): void => {
      const bw = c.measureText(text).width + 26;
      c.fillStyle = bg;
      rr(c, w / 2 - bw / 2, y, bw, 24, 12);
      c.fill();
      c.fillStyle = fg;
      c.fillText(text, w / 2, y + 12.5);
      y += 30;
    };

    for (const t of ["A", "B"] as const) if (g.skipTurns[t] > 0) badge(teamNameOf(g, t) + " owes a skip (spent Dragon)", "rgba(60,40,20,0.82)", "#FFD08A");
    if (g.bannerT > 0 && g.banner) {
      const bw = c.measureText(g.banner).width + 30;
      c.globalAlpha = Math.min(1, g.bannerT / 0.5);
      c.fillStyle = "rgba(120,30,40,0.9)";
      rr(c, w / 2 - bw / 2, y + 4, bw, 28, 14);
      c.fill();
      c.strokeStyle = "rgba(255,200,110,0.8)";
      c.lineWidth = 1.5;
      c.stroke();
      c.fillStyle = "#FFE2A8";
      c.fillText(g.banner, w / 2, y + 18.5);
    }
    c.restore();
  };

  // Radial glows are pre-rendered once into small sprites and stamped with drawImage: allocating a fresh
  // CanvasGradient per glow per frame was a major GC / fill-rate cost on iPhone Safari.
  const glowSprites = new Map<string, HTMLCanvasElement>();
  const GLOW_SPRITE_PX = 96;
  const glowSprite = (key: string, paint: (gc: CanvasRenderingContext2D, r: number) => void): HTMLCanvasElement | null => {
    const hit = glowSprites.get(key);
    if (hit) return hit;
    if (glowSprites.size > 96) glowSprites.clear();
    const cv = document.createElement("canvas");
    cv.width = cv.height = GLOW_SPRITE_PX * 2;
    const gc = cv.getContext("2d");
    if (!gc) return null;
    paint(gc, GLOW_SPRITE_PX);
    glowSprites.set(key, cv);
    return cv;
  };
  const glowPool = (c: Ctx, x: number, y: number, r: number, inner: string, outer: string): void => {
    if (r <= 0) return;
    const img = glowSprite("p|" + inner + "|" + outer, (gc, R0) => {
      const grd = gc.createRadialGradient(R0, R0, 0, R0, R0, R0);
      grd.addColorStop(0, inner);
      grd.addColorStop(1, outer);
      gc.fillStyle = grd;
      gc.fillRect(0, 0, R0 * 2, R0 * 2);
    });
    if (img) c.drawImage(img, x - r, y - r, r * 2, r * 2);
  };

  const drawTwilightTint = (c: Ctx, g: Game): void => {
    // cool twilight wash over terrain, props, castles and crew (multiply keeps outlines crisp)
    c.save();
    c.globalCompositeOperation = "multiply";
    c.fillStyle = "#8E93C4";
    c.fillRect(g.cam - 20, -20, viewWidth() + 40, WORLD_HEIGHT + 40);
    c.restore();
    c.save();
    c.globalCompositeOperation = "source-over";
    c.fillStyle = "rgba(24, 26, 64, 0.16)";
    c.fillRect(g.cam - 20, -20, viewWidth() + 40, WORLD_HEIGHT + 40);
    c.restore();
  };

  // multi-stop soft falloff so firelight hugs the flame instead of washing out the stone
  const softGlow = (c: Ctx, x: number, y: number, r: number, rgb: string, alpha: number): void => {
    if (r <= 0 || alpha <= 0) return;
    const img = glowSprite("s|" + rgb, (gc, R0) => {
      const grd = gc.createRadialGradient(R0, R0, 0, R0, R0, R0);
      grd.addColorStop(0, "rgba(" + rgb + ",1)");
      grd.addColorStop(0.35, "rgba(" + rgb + ",0.45)");
      grd.addColorStop(0.7, "rgba(" + rgb + ",0.12)");
      grd.addColorStop(1, "rgba(" + rgb + ",0)");
      gc.fillStyle = grd;
      gc.fillRect(0, 0, R0 * 2, R0 * 2);
    });
    if (!img) return;
    const prev = c.globalAlpha;
    c.globalAlpha = prev * Math.min(1, alpha);
    c.drawImage(img, x - r, y - r, r * 2, r * 2);
    c.globalAlpha = prev;
  };

  const drawLightPools = (c: Ctx, g: Game): void => {
    c.save();
    c.globalCompositeOperation = "lighter";
    for (const team of ["A", "B"] as const) {
      const cs = g.world.castles[team];
      const x0 = cs.keep.x;
      const base = cs.keep.y + KEEP_H;
      const stage = damageStage(visualHp(team));
      const flick = 0.85 + Math.sin(g.time * 11 + (team === "A" ? 0 : 2)) * 0.1 + Math.sin(g.time * 23) * 0.05;
      if (stage !== "rubble") {
        for (const bx of [x0 + 30, x0 + KEEP_W - 30]) softGlow(c, bx, cs.battlement.y - 22, 40 * flick, "255,170,80", 0.16);
        for (const col of [1, 5]) softGlow(c, x0 + col * 20 + 10, cs.keep.y + 30, 24 * flick, "255,190,100", stage === "burning" ? 0.22 : 0.1);
        glowPool(c, x0 + KEEP_W / 2, base - 22, 40, "rgba(255,170,80,0.16)", "rgba(255,120,30,0)");
      }
      if (stage === "burning" || stage === "rubble") {
        const f2 = 0.8 + Math.sin(g.time * 14 + 1) * 0.15;
        softGlow(c, x0 + KEEP_W / 2, base - 30, 120 * f2, "255,110,40", 0.26);
        softGlow(c, x0 + KEEP_W / 2, base - 30, 60 * f2, "255,200,100", 0.18);
      }
    }
    // moonlit shimmer on the river
    glowPool(c, (RIVER.x0 + RIVER.x1) / 2, RIVER.surfaceY + 20, 150, "rgba(90,220,230,0.16)", "rgba(40,120,180,0)");
    c.restore();
  };

  const drawVignette = (c: Ctx, w: number, h: number): void => {
    const v = c.createRadialGradient(w / 2, h * 0.48, Math.min(w, h) * 0.42, w / 2, h * 0.48, Math.max(w, h) * 0.78);
    v.addColorStop(0, "rgba(4,6,20,0)");
    v.addColorStop(1, "rgba(4,6,20,0.62)");
    c.fillStyle = v;
    c.fillRect(0, 0, w, h);
  };

  const drawBursts = (c: Ctx, g: Game): void => {
    c.save();
    c.globalCompositeOperation = "lighter";
    for (const b of g.bursts) {
      const k = b.age / b.life;
      const fade = 1 - k;
      const ease = 1 - Math.pow(1 - k, 3);
      if (b.weapon === "arcane_fireball") {
        const r = 10 + ease * (b.big ? 70 : 44);
        c.strokeStyle = "rgba(120,230,255," + (fade * 0.9).toFixed(3) + ")";
        c.lineWidth = 5 * fade + 1;
        c.beginPath(); c.arc(b.x, b.y, r, 0, Math.PI * 2); c.stroke();
        c.strokeStyle = "rgba(240,90,255," + (fade * 0.8).toFixed(3) + ")";
        c.lineWidth = 3 * fade + 0.5;
        c.beginPath(); c.arc(b.x, b.y, r * 0.7, 0, Math.PI * 2); c.stroke();
        glowPool(c, b.x, b.y, r * 1.1, "rgba(220,200,255," + (fade * 0.7).toFixed(3) + ")", "rgba(160,60,255,0)");
      } else if (b.weapon === "catapult_boulder") {
        const r = 8 + ease * (b.big ? 64 : 40);
        glowPool(c, b.x, b.y, r, "rgba(255,220,150," + (fade * 0.8).toFixed(3) + ")", "rgba(255,120,30,0)");
        c.strokeStyle = "rgba(255,190,110," + (fade * 0.85).toFixed(3) + ")";
        c.lineWidth = 4 * fade + 1;
        c.beginPath(); c.arc(b.x, b.y, r, 0, Math.PI * 2); c.stroke();
      } else if (b.weapon === "coreflash") {
        const r = 10 + ease * 80;
        glowPool(c, b.x, b.y, r * 1.2, "rgba(255,226,120," + (fade * 0.85).toFixed(3) + ")", "rgba(255,180,40,0)");
        c.strokeStyle = "rgba(255,236,160," + (fade * 0.95).toFixed(3) + ")";
        c.lineWidth = 5 * fade + 1;
        c.beginPath(); c.arc(b.x, b.y, r, 0, Math.PI * 2); c.stroke();
      } else if (b.weapon === "critflash" || b.weapon === "burnflash") {
        const burn = b.weapon === "burnflash";
        const r = 14 + ease * 95;
        glowPool(c, b.x, b.y, r * 1.3, burn ? "rgba(255,90,200," + (fade * 0.8).toFixed(3) + ")" : "rgba(255,220,110," + (fade * 0.85).toFixed(3) + ")", burn ? "rgba(255,120,30,0)" : "rgba(255,190,40,0)");
        c.strokeStyle = burn ? "rgba(255,150,70," + (fade * 0.95).toFixed(3) + ")" : "rgba(255,240,170," + (fade * 0.95).toFixed(3) + ")";
        c.lineWidth = 4 * fade + 1;
        c.beginPath(); c.arc(b.x, b.y, r, 0, Math.PI * 2); c.stroke();
        c.beginPath(); c.arc(b.x, b.y, r * 0.6, 0, Math.PI * 2); c.stroke();
      } else if (b.weapon === "lightningflash") {
        const r = 12 + ease * (b.big ? 92 : 68);
        glowPool(c, b.x, b.y, r * 1.25, "rgba(140,240,255," + (fade * 0.85).toFixed(3) + ")", "rgba(70,165,255,0)");
        c.strokeStyle = "rgba(111,245,255," + (fade * 0.95).toFixed(3) + ")";
        c.lineWidth = 4.5 * fade + 1;
        c.beginPath(); c.arc(b.x, b.y, r, 0, Math.PI * 2); c.stroke();
        c.strokeStyle = "rgba(255,246,185," + (fade * 0.9).toFixed(3) + ")";
        c.lineWidth = 2.6 * fade + 0.6;
        c.beginPath(); c.arc(b.x, b.y, r * 0.62, 0, Math.PI * 2); c.stroke();
      } else if (b.weapon === "splash") {
        const r = 6 + ease * 36;
        c.strokeStyle = "rgba(150,240,255," + (fade * 0.8).toFixed(3) + ")";
        c.lineWidth = 3 * fade + 0.5;
        c.beginPath(); c.ellipse(b.x, b.y, r, r * 0.35, 0, 0, Math.PI * 2); c.stroke();
      } else {
        const r = 6 + ease * (b.big ? 40 : 24);
        glowPool(c, b.x, b.y, r, "rgba(255,240,190," + (fade * 0.8).toFixed(3) + ")", "rgba(255,200,80,0)");
        c.strokeStyle = "rgba(255,230,150," + (fade * 0.8).toFixed(3) + ")";
        c.lineWidth = 2.5 * fade + 0.5;
        c.beginPath(); c.arc(b.x, b.y, r, 0, Math.PI * 2); c.stroke();
      }
    }
    c.restore();
  };

  const drawWeatherTint = (c: Ctx, w: number, h: number, g: Game): void => {
    if (g.weather === "none") return;
    const kind: AnnounceKind =
      g.weather === "bloodmoon" ? "blood_moon"
      : g.weather === "darkmoon" ? "dark_moon"
      : g.weather === "storm" ? "heavy_storm"
      : "lightning_storm";
    const vis = effectVis(kind);
    if (vis <= 0.001) return;
    c.save();
    c.globalAlpha = vis;
    // Moons rise into place on arrival and sink away on departure.
    const rise = (1 - vis) * h * 0.3;
    if (g.weather === "darkmoon") {
      c.fillStyle = "rgba(24,14,58,0.5)";
      c.fillRect(0, 0, w, h);
      const bx = w * 0.78, by = h * 0.16 + rise, br = h * 0.075;
      const glow = c.createRadialGradient(bx, by, br * 0.9, bx, by, br * 3.4);
      glow.addColorStop(0, "rgba(150,110,255,0.6)");
      glow.addColorStop(0.35, "rgba(90,60,200,0.25)");
      glow.addColorStop(1, "rgba(60,30,160,0)");
      c.fillStyle = glow;
      c.fillRect(0, 0, w, h);
      // Eclipsed obsidian disc with a thin violet corona.
      c.fillStyle = "#0B0718";
      c.beginPath();
      c.arc(bx, by, br, 0, Math.PI * 2);
      c.fill();
      c.lineWidth = Math.max(1.5, br * 0.08);
      c.strokeStyle = "rgba(190,160,255,0.9)";
      c.stroke();
    } else if (g.weather === "bloodmoon") {
      c.fillStyle = "rgba(150,30,40,0.42)";
      c.fillRect(0, 0, w, h);
      const bx = w * 0.78, by = h * 0.16 + rise, br = h * 0.07;
      const glow = c.createRadialGradient(bx, by, br * 0.4, bx, by, br * 3.2);
      glow.addColorStop(0, "rgba(255,150,90,0.75)");
      glow.addColorStop(0.4, "rgba(230,90,60,0.35)");
      glow.addColorStop(1, "rgba(200,60,50,0)");
      c.fillStyle = glow;
      c.fillRect(0, 0, w, h);
      c.fillStyle = "#E8613F";
      c.beginPath();
      c.arc(bx, by, br, 0, Math.PI * 2);
      c.fill();
      c.fillStyle = "rgba(255,190,120,0.55)";
      c.beginPath();
      c.arc(bx - br * 0.25, by - br * 0.2, br * 0.55, 0, Math.PI * 2);
      c.fill();
    } else if (g.weather === "storm") {
      c.fillStyle = "rgba(20,26,44,0.46)";
      c.fillRect(0, 0, w, h);
    } else if (g.weather === "lightning") {
      // Moody deep-indigo twilight storm sky so bright white-yellow bubbles and electric-blue bolts pop sharply.
      const stormSky = c.createLinearGradient(0, 0, 0, h);
      stormSky.addColorStop(0, "rgba(10, 14, 42, 0.62)");
      stormSky.addColorStop(0.55, "rgba(18, 28, 66, 0.42)");
      stormSky.addColorStop(1, "rgba(24, 34, 68, 0.22)");
      c.fillStyle = stormSky;
      c.fillRect(0, 0, w, h);
      // Subtle slow-breathing upper cloud electric sheen.
      const pulse = 0.08 + 0.06 * Math.sin(g.time * 1.9);
      const sheen = c.createRadialGradient(w * 0.5, h * 0.08, 10, w * 0.5, h * 0.08, Math.max(w, h) * 0.62);
      sheen.addColorStop(0, "rgba(95, 195, 255, " + pulse.toFixed(3) + ")");
      sheen.addColorStop(1, "rgba(40, 90, 210, 0)");
      c.fillStyle = sheen;
      c.fillRect(0, 0, w, h * 0.65);
    }
    c.restore();
  };

  const drawSkyLive = (c: Ctx, w: number, h: number, g: Game): void => drawSky(c, w, h, g, true);

  const drawSky = (c: Ctx, w: number, h: number, g: Game, skipBase = false): void => {
    const sky = c.createLinearGradient(0, 0, 0, h);
    sky.addColorStop(0, "#0E1230");
    sky.addColorStop(0.45, "#232A55");
    sky.addColorStop(0.8, "#3E4470");
    sky.addColorStop(1, "#6A5A78");
    if (!skipBase) {
      c.fillStyle = sky;
      c.fillRect(0, 0, w, h);
    }
    // stars
    for (let i = 0; i < 90; i++) {
      const sx = hash01(i * 3 + 11) * w;
      const sy = hash01(i * 7 + 5) * h * 0.55;
      const tw = 0.45 + 0.55 * Math.abs(Math.sin(g.time * (0.6 + hash01(i) * 1.4) + i));
      c.fillStyle = "rgba(230,236,255," + (tw * 0.85).toFixed(3) + ")";
      c.beginPath();
      c.arc(sx, sy, 0.6 + hash01(i * 13) * 1.1, 0, Math.PI * 2);
      c.fill();
    }
    // moon + halo
    const mx = w * 0.78, my = h * 0.16;
    const sun = c.createRadialGradient(mx, my, 4, mx, my, h * 0.42);
    sun.addColorStop(0, "rgba(200,230,255,0.55)");
    sun.addColorStop(0.2, "rgba(140,170,230,0.22)");
    sun.addColorStop(1, "rgba(120,140,220,0)");
    c.fillStyle = sun;
    c.fillRect(0, 0, w, h);
    const mr = h * 0.055;
    c.fillStyle = "#EEF3FF";
    c.beginPath();
    c.arc(mx, my, mr, 0, Math.PI * 2);
    c.fill();
    c.fillStyle = "#0E1230";
    c.beginPath();
    c.arc(mx - mr * 0.42, my - mr * 0.18, mr * 0.86, 0, Math.PI * 2);
    c.fill();
    // clouds (parallax)
    const clouds: readonly [number, number, number][] = [[120, 70, 1], [520, 120, 0.75], [900, 55, 1.15], [1300, 110, 0.85], [1650, 80, 1]];
    for (const [bx, by, s] of clouds) {
      const span = w + 400;
      const x = ((bx + g.time * 9 * s - g.cam * 0.15 * (h / WORLD_HEIGHT)) % span + span) % span - 200;
      const y = (by / WORLD_HEIGHT) * h;
      const k = (h / WORLD_HEIGHT) * s;
      c.fillStyle = "rgba(120,128,170,0.42)";
      c.beginPath();
      c.ellipse(x, y, 46 * k, 16 * k, 0, 0, Math.PI * 2);
      c.ellipse(x + 30 * k, y - 10 * k, 30 * k, 18 * k, 0, 0, Math.PI * 2);
      c.ellipse(x - 28 * k, y - 6 * k, 26 * k, 15 * k, 0, 0, Math.PI * 2);
      c.fill();
    }
  };

  const drawBackdrop = (c: Ctx, g: Game, parallax = true): void => {
    // distant hills with parallax
    const px = parallax ? g.cam * 0.35 : 0;
    c.save();
    c.translate(px, 0);
    c.fillStyle = "#2B3458";
    c.beginPath();
    c.moveTo(-400, 500);
    for (let x = -400; x <= WORLD_WIDTH + 400; x += 20) {
      const y = 300 + Math.sin(x * 0.004 + 1.3) * 40 + Math.sin(x * 0.011) * 14;
      c.lineTo(x, y);
    }
    c.lineTo(WORLD_WIDTH + 400, 500);
    c.closePath();
    c.fill();
    c.fillStyle = "#243E3C";
    c.beginPath();
    c.moveTo(-400, 500);
    for (let x = -400; x <= WORLD_WIDTH + 400; x += 20) {
      const y = 345 + Math.sin(x * 0.005 + 0.2) * 30 + Math.sin(x * 0.013 + 2) * 10;
      c.lineTo(x, y);
    }
    c.lineTo(WORLD_WIDTH + 400, 500);
    c.closePath();
    c.fill();
    c.restore();
  };

  const terrainPath = (c: Ctx, g: Game): void => {
    c.beginPath();
    c.moveTo(-280, WORLD_HEIGHT + 20);
    for (let x = -280; x <= WORLD_WIDTH + 280; x += 6) c.lineTo(x, g.world.getTerrainY(x));
    c.lineTo(WORLD_WIDTH + 280, WORLD_HEIGHT + 20);
    c.closePath();
  };

  const drawTerrain = (c: Ctx, g: Game, part: "all" | "static" | "live" = "all"): void => {
    if (part !== "live") {
    drawTerrainStatic(c, g);
    }
    if (part === "static") return;
    drawTerrainLive(c, g);
  };

  const drawTerrainStatic = (c: Ctx, g: Game): void => {
    const grad = c.createLinearGradient(0, 280, 0, 500);
    grad.addColorStop(0, "#3F7A52");
    grad.addColorStop(0.5, "#2C5C42");
    grad.addColorStop(1, "#1B3B30");
    terrainPath(c, g);
    c.fillStyle = grad;
    c.fill();
    // darker grass band just under the surface
    c.save();
    terrainPath(c, g);
    c.clip();
    c.strokeStyle = "rgba(47,110,42,0.35)";
    c.lineWidth = 10;
    c.beginPath();
    for (let x = -280; x <= WORLD_WIDTH + 280; x += 6) {
      const y = g.world.getTerrainY(x) + 9;
      if (x === -280) c.moveTo(x, y);
      else c.lineTo(x, y);
    }
    c.stroke();
    // soil near the riverbed
    c.fillStyle = "#8A6A3E";
    c.fillRect(RIVER.x0 - 30, RIVER.bedY - 6, RIVER.x1 - RIVER.x0 + 60, 60);
    c.restore();
    // crisp outline on the grass surface
    c.strokeStyle = "#16301F";
    c.lineWidth = 2.4;
    c.beginPath();
    for (let x = -280; x <= WORLD_WIDTH + 280; x += 6) {
      const y = g.world.getTerrainY(x);
      if (x === -280) c.moveTo(x, y);
      else c.lineTo(x, y);
    }
    c.stroke();
  };

  const drawTerrainLive = (c: Ctx, g: Game): void => {
    // soft hand-drawn bushes (behind the grass, spanning behind-castle over-pan margins too)
    for (let i = 0; i < 30; i++) {
      const x = -220 + hash01(i * 41 + 3) * (WORLD_WIDTH + 440);
      if (x > RIVER.x0 - 30 && x < RIVER.x1 + 30) continue;
      const y = g.world.getTerrainY(x) + 2;
      const s = 0.8 + hash01(i * 23 + 7) * 0.6;
      const sway = Math.sin(g.time * 1.1 + i) * 0.8 + g.wind * 0.02;
      c.fillStyle = hash01(i * 5) < 0.5 ? "#2C5A3E" : "#336646";
      c.beginPath();
      c.ellipse(x - 9 * s, y - 5 * s, 10 * s, 6.5 * s, 0, 0, Math.PI * 2);
      c.ellipse(x + 9 * s + sway, y - 5 * s, 10 * s, 6.5 * s, 0, 0, Math.PI * 2);
      c.ellipse(x + sway, y - 10 * s, 12 * s, 9 * s, 0, 0, Math.PI * 2);
      c.fill();
      c.fillStyle = "rgba(120,190,120,0.22)";
      c.beginPath();
      c.ellipse(x - 3 * s + sway, y - 13 * s, 6 * s, 3.5 * s, -0.3, 0, Math.PI * 2);
      c.fill();
    }
    // layered grass tufts, swaying flowers, clover & wildflowers
    for (let i = 0; i < 370; i++) {
      const x = -220 + hash01(i * 7 + 1) * (WORLD_WIDTH + 440);
      if (x > RIVER.x0 - 8 && x < RIVER.x1 + 8) continue;
      const y = g.world.getTerrainY(x);
      const s = 0.7 + hash01(i * 13 + 5) * 0.7;
      const sway = Math.sin(g.time * 1.6 + i) * 1.2 + g.wind * 0.04;
      c.strokeStyle = hash01(i * 3) < 0.5 ? "#2F6A48" : "#3A7C52";
      c.lineWidth = 1.8;
      c.lineCap = "round";
      c.beginPath();
      c.moveTo(x, y + 1);
      c.quadraticCurveTo(x - 3 * s + sway, y - 5 * s, x - 5 * s + sway, y - 9 * s);
      c.moveTo(x, y + 1);
      c.quadraticCurveTo(x + sway, y - 6 * s, x + sway * 1.2, y - 11 * s);
      c.moveTo(x, y + 1);
      c.quadraticCurveTo(x + 3 * s + sway, y - 5 * s, x + 5 * s + sway, y - 8 * s);
      c.stroke();
      const kind = hash01(i * 17 + 9);
      if (kind < 0.16) {
        // swaying flower on a stem
        const fx = x + 7 + sway * 1.6;
        const fh = 12 + hash01(i * 29) * 8;
        c.strokeStyle = "#3A7C52";
        c.lineWidth = 1.4;
        c.beginPath();
        c.moveTo(x + 7, y + 1);
        c.quadraticCurveTo(x + 7 + sway, y - fh * 0.5, fx, y - fh);
        c.stroke();
        const petal = hash01(i * 19) < 0.34 ? "#FFF4D6" : hash01(i * 19) < 0.67 ? "#F6B7D2" : "#C9B6F2";
        c.fillStyle = petal;
        for (let k = 0; k < 5; k++) {
          const a = (k / 5) * Math.PI * 2 + g.time * 0.2;
          c.beginPath();
          c.arc(fx + Math.cos(a) * 2.6, y - fh + Math.sin(a) * 2.6, 1.9, 0, Math.PI * 2);
          c.fill();
        }
        c.fillStyle = "#F2C14E";
        c.beginPath();
        c.arc(fx, y - fh, 1.5, 0, Math.PI * 2);
        c.fill();
      } else if (kind < 0.3) {
        // clover cluster
        c.fillStyle = "#4C9A5A";
        for (let k = 0; k < 3; k++) {
          const a = (k / 3) * Math.PI * 2 - Math.PI / 2;
          c.beginPath();
          c.arc(x + 8 + Math.cos(a) * 2.4 + sway * 0.4, y - 4 + Math.sin(a) * 2.2, 2.3, 0, Math.PI * 2);
          c.fill();
        }
      } else if (kind < 0.38) {
        c.fillStyle = hash01(i * 19) < 0.5 ? "#FFF4D6" : "#F6B7D2";
        c.beginPath();
        c.arc(x + 7, y - 4, 2.2, 0, Math.PI * 2);
        c.fill();
      }
    }
  };

  const drawRiver = (c: Ctx, g: Game): void => {
    const x0 = RIVER.x0;
    const x1 = RIVER.x1;
    // banks
    c.fillStyle = "#9C7A49";
    c.beginPath();
    c.moveTo(x0 - 22, BANK_Y - 2);
    c.lineTo(x0, RIVER.bedY);
    c.lineTo(x0 + 14, RIVER.bedY);
    c.lineTo(x0 - 6, BANK_Y - 2);
    c.closePath();
    c.fill();
    c.beginPath();
    c.moveTo(x1 + 22, BANK_Y - 2);
    c.lineTo(x1, RIVER.bedY);
    c.lineTo(x1 - 14, RIVER.bedY);
    c.lineTo(x1 + 6, BANK_Y - 2);
    c.closePath();
    c.fill();
    // water body
    const wg = c.createLinearGradient(0, RIVER.surfaceY, 0, WORLD_HEIGHT);
    wg.addColorStop(0, "#2FA6B8");
    wg.addColorStop(1, "#123E66");
    c.fillStyle = wg;
    c.beginPath();
    c.moveTo(x0 - 4, RIVER.surfaceY);
    for (let x = x0 - 4; x <= x1 + 4; x += 6) c.lineTo(x, RIVER.surfaceY + Math.sin(x * 0.08 + g.time * 2.4) * 1.8);
    c.lineTo(x1 + 10, WORLD_HEIGHT + 10);
    c.lineTo(x0 - 10, WORLD_HEIGHT + 10);
    c.closePath();
    c.fill();
    c.strokeStyle = "rgba(255,255,255,0.7)";
    c.lineWidth = 1.6;
    c.beginPath();
    for (let x = x0 - 4; x <= x1 + 4; x += 6) {
      const y = RIVER.surfaceY + Math.sin(x * 0.08 + g.time * 2.4) * 1.8;
      if (x === x0 - 4) c.moveTo(x, y);
      else c.lineTo(x, y);
    }
    c.stroke();
    // shimmering ripples
    c.save();
    c.beginPath();
    c.rect(x0 - 6, RIVER.surfaceY, x1 - x0 + 12, WORLD_HEIGHT - RIVER.surfaceY);
    c.clip();
    c.strokeStyle = "rgba(255,255,255,0.55)";
    c.lineWidth = 2;
    c.lineCap = "round";
    for (let i = 0; i < 9; i++) {
      const y = RIVER.surfaceY + 8 + i * 7;
      const drift = ((g.time * (14 + i * 3) + i * 47) % (x1 - x0 + 60)) - 30;
      const x = x0 + drift;
      const len = 16 + (i % 3) * 8;
      c.beginPath();
      c.moveTo(x, y + Math.sin(g.time * 3 + i) * 1.2);
      c.quadraticCurveTo(x + len / 2, y - 2.5, x + len, y);
      c.stroke();
      c.beginPath();
      c.moveTo(x - 90, y + 3);
      c.quadraticCurveTo(x - 90 + len / 2, y + 0.5, x - 90 + len, y + 3);
      c.stroke();
    }
    c.restore();
    // reeds at the banks
    for (const [bx, dir] of [[x0 - 12, -1], [x1 + 12, 1]] as const) {
      for (let i = 0; i < 4; i++) {
        const x = bx + dir * i * 5;
        const sway = Math.sin(g.time * 1.8 + i) * 2;
        c.strokeStyle = "#3E7E36";
        c.lineWidth = 2;
        c.beginPath();
        c.moveTo(x, BANK_Y + 8);
        c.quadraticCurveTo(x + sway, BANK_Y - 12, x + sway * 1.5, BANK_Y - 26 - i * 2);
        c.stroke();
        c.fillStyle = "#7A5230";
        c.beginPath();
        c.ellipse(x + sway * 1.5, BANK_Y - 28 - i * 2, 2, 5, 0, 0, Math.PI * 2);
        c.fill();
      }
    }
  };

  const drawSpikes = (c: Ctx): void => {
    for (const s of SPIKES) {
      const base = BANK_Y + 4;
      for (let i = 0; i < 5; i++) {
        const x = s.x + 6 + i * 12;
        const lean = i % 2 === 0 ? -3 : 3;
        c.beginPath();
        c.moveTo(x - 4, base);
        c.lineTo(x + lean, base - 30 - (i % 3) * 3);
        c.lineTo(x + 4, base);
        c.closePath();
        outlined(c, "#A56B3C", 1.6);
      }
      c.fillStyle = "#7A4E2B";
      c.fillRect(s.x + 2, base - 14, s.w - 4, 3.5);
    }
  };

  // Organic animated flame: layered swaying teardrops + soft glow + rising embers. Base at (x, y).
  const drawOrganicFlame = (c: Ctx, x: number, y: number, size: number, t: number, seed: number): void => {
    const flick = Math.sin(t * 11 + seed) * 0.5 + Math.sin(t * 17 + seed * 2.3) * 0.3;
    c.save();
    c.globalCompositeOperation = "lighter";
    const gr = size * (1.5 + flick * 0.08);
    const glow = c.createRadialGradient(x, y - size * 0.45, 0, x, y - size * 0.45, gr);
    glow.addColorStop(0, "rgba(255,170,80,0.26)");
    glow.addColorStop(0.45, "rgba(255,130,50,0.09)");
    glow.addColorStop(1, "rgba(255,110,40,0)");
    c.fillStyle = glow;
    c.beginPath();
    c.arc(x, y - size * 0.45, gr, 0, Math.PI * 2);
    c.fill();
    c.restore();
    const tongue = (w: number, h: number, sway: number, color: string): void => {
      c.fillStyle = color;
      c.beginPath();
      c.moveTo(x - w, y);
      c.bezierCurveTo(x - w * 1.15, y - h * 0.45, x - w * 0.35 + sway * 0.5, y - h * 0.7, x + sway, y - h);
      c.bezierCurveTo(x + w * 0.25 + sway * 0.6, y - h * 0.62, x + w * 1.15, y - h * 0.42, x + w, y);
      c.quadraticCurveTo(x, y + w * 0.35, x - w, y);
      c.closePath();
      c.fill();
    };
    const h = size * (1.55 + flick * 0.14);
    const sway = Math.sin(t * 7 + seed) * size * 0.22 + Math.sin(t * 13 + seed) * size * 0.08;
    tongue(size * 0.5, h, sway, "rgba(214,62,28,0.92)");
    tongue(size * 0.34, h * 0.74, sway * 0.7 + Math.sin(t * 9 + seed) * size * 0.08, "rgba(255,146,44,0.95)");
    tongue(size * 0.18, h * 0.42, sway * 0.35, "rgba(255,232,150,0.95)");
    // tiny rising embers
    for (let i = 0; i < 3; i++) {
      const ph = (t * (0.6 + i * 0.17) + seed * 0.37 + i * 0.33) % 1;
      const ex = x + Math.sin(t * 3 + i * 2.1 + seed) * size * 0.35 + sway * ph;
      const ey = y - size * 0.6 - ph * size * 1.8;
      c.fillStyle = "rgba(255," + (190 - i * 20) + ",90," + ((1 - ph) * 0.8).toFixed(3) + ")";
      c.beginPath();
      c.arc(ex, ey, 1.3 * (1 - ph * 0.5), 0, Math.PI * 2);
      c.fill();
    }
  };

  // Custom twilight cypress/pine, rooted into the terrain with a contact shadow.
  const drawCypress = (c: Ctx, g: Game, x: number, h: number, seed: number): void => {
    const ground = g.world.getTerrainY(x);
    const slope = (g.world.getTerrainY(x + 6) - g.world.getTerrainY(x - 6)) / 12;
    const w = h * 0.34;
    c.save();
    c.fillStyle = "rgba(6,14,14,0.38)";
    c.beginPath();
    c.ellipse(x + 3, ground + 2, w * 0.95, 4.2, Math.atan(slope), 0, Math.PI * 2);
    c.fill();
    // trunk sunk into the ground
    c.fillStyle = "#3A2A24";
    c.fillRect(x - 2.4, ground - h * 0.2, 4.8, h * 0.2 + 7);
    const sway = Math.sin(g.time * 0.9 + seed) * 1.2 + g.wind * 0.015;
    const top = ground - h;
    const base = ground - h * 0.14;
    c.beginPath();
    c.moveTo(x + sway, top);
    c.bezierCurveTo(x + w * 0.55 + sway * 0.6, top + h * 0.3, x + w * 0.95, base - h * 0.18, x + w * 0.62, base);
    c.quadraticCurveTo(x, base + 4, x - w * 0.62, base);
    c.bezierCurveTo(x - w * 0.95, base - h * 0.18, x - w * 0.5 + sway * 0.6, top + h * 0.32, x + sway, top);
    c.closePath();
    const grad = c.createLinearGradient(x - w, top, x + w, base);
    grad.addColorStop(0, "#2F6B55");
    grad.addColorStop(0.55, "#1F4A3E");
    grad.addColorStop(1, "#14322C");
    c.fillStyle = grad;
    c.fill();
    c.strokeStyle = "rgba(10,22,20,0.85)";
    c.lineWidth = 1.6;
    c.stroke();
    // soft rim light on the moon side (right)
    c.strokeStyle = "rgba(150,220,200,0.38)";
    c.lineWidth = 1.4;
    c.beginPath();
    c.moveTo(x + sway, top + 2);
    c.bezierCurveTo(x + w * 0.5 + sway * 0.6, top + h * 0.3, x + w * 0.88, base - h * 0.18, x + w * 0.58, base - 1);
    c.stroke();
    // subtle tier lines
    c.strokeStyle = "rgba(8,20,18,0.35)";
    c.lineWidth = 1.1;
    for (let k = 1; k <= 3; k++) {
      const yy = top + h * (0.22 * k + 0.12);
      const ww = w * (0.35 + k * 0.17);
      c.beginPath();
      c.moveTo(x - ww, yy);
      c.quadraticCurveTo(x, yy + 5, x + ww, yy);
      c.stroke();
    }
    c.restore();
  };

  const drawVortex = (c: Ctx, g: Game): void => {
    const t = g.time;
    const top = VORTEX.topY;
    const bot = RIVER.surfaceY + 6;
    c.save();
    c.globalCompositeOperation = "lighter";
    // funnel glow
    c.beginPath();
    c.moveTo(VORTEX.cx - vortexHalfWidth(top), top);
    for (let y = top; y <= bot; y += 12) c.lineTo(VORTEX.cx - vortexHalfWidth(y) + Math.sin(t * 3 + y * 0.03) * 6, y);
    for (let y = bot; y >= top; y -= 12) c.lineTo(VORTEX.cx + vortexHalfWidth(y) + Math.sin(t * 3 + y * 0.03 + 2) * 6, y);
    c.closePath();
    const hwTop = vortexHalfWidth(top);
    const fg = c.createLinearGradient(VORTEX.cx - hwTop, 0, VORTEX.cx + hwTop, 0);
    fg.addColorStop(0, "rgba(70,230,220,0.05)");
    fg.addColorStop(0.5, "rgba(120,110,255,0.2)");
    fg.addColorStop(1, "rgba(190,90,255,0.05)");
    c.fillStyle = fg;
    c.fill();
    // Base glow on the water (cached sprite, squashed into an ellipse).
    const baseR = VORTEX.r * 1.3;
    c.save();
    c.translate(VORTEX.cx, RIVER.surfaceY);
    c.scale(1, 0.24);
    glowPool(c, 0, 0, baseR, "rgba(90,240,230,0.45)", "rgba(120,80,255,0)");
    c.restore();
    // swirling rings
    for (let k = 0; k < 9; k++) {
      const ph = ((k / 9) + t * 0.22) % 1;
      const y = bot - ph * (bot - top);
      const hw = vortexHalfWidth(y) * (0.92 + 0.06 * Math.sin(t * 4 + k));
      const wob = Math.sin(t * 5 + k) * 3;
      c.lineWidth = 2.2 + (1 - ph) * 1.6;
      c.strokeStyle = k % 2 ? "rgba(170,120,255," + (0.75 * (1 - ph * 0.4)).toFixed(3) + ")" : "rgba(110,240,230," + (0.8 * (1 - ph * 0.4)).toFixed(3) + ")";
      c.beginPath();
      c.ellipse(VORTEX.cx + Math.sin(t * 2 + k) * 5, y + wob, hw, hw * 0.2, 0, 0, Math.PI);
      c.stroke();
      // bright front spark on each ring
      const sp = t * 4 + k * 1.3;
      c.fillStyle = "rgba(230,255,250,0.9)";
      c.beginPath();
      c.arc(VORTEX.cx + Math.cos(sp) * hw, y + Math.sin(sp) * hw * 0.2 + wob, 2.4, 0, Math.PI * 2);
      c.fill();
    }
    // spiral streaks
    c.lineWidth = 1.6;
    for (let s = 0; s < 3; s++) {
      c.beginPath();
      for (let y = bot; y >= top; y -= 8) {
        const ph = (bot - y) * 0.035 + t * 3.2 + (s * Math.PI * 2) / 3;
        const px = VORTEX.cx + Math.cos(ph) * vortexHalfWidth(y) * 0.85;
        if (y === bot) c.moveTo(px, y); else c.lineTo(px, y);
      }
      c.strokeStyle = s === 1 ? "rgba(200,150,255,0.55)" : "rgba(140,245,235,0.55)";
      c.stroke();
    }
    c.restore();
    // Suction arrows: curved arrows OUTSIDE the funnel on both sides, sweeping INWARD (with the spin) into it, so the
    // tornado clearly reads as "inhales shots". They glide inward and fade as they reach the funnel wall.
    c.save();
    c.lineCap = "round";
    c.lineJoin = "round";
    const boost = showcaseBoost("tornado");
    const inward = (side: 1 | -1, y: number, ph: number): void => {
      const wall = vortexHalfWidth(y);
      const reach = 92 + 26 * boost;
      // From outside (ph = 0) to the wall (ph = 1).
      const x0 = VORTEX.cx + side * (wall + reach * (1 - ph) + 30);
      const x1 = VORTEX.cx + side * (wall + reach * (1 - ph) - 18);
      // Curve dips with the funnel's spin so the pull reads as a swirl, not a push.
      const bend = 14 * (side === 1 ? -1 : 1);
      const a = Math.sin(Math.min(1, ph * 1.15) * Math.PI) * (0.85 + 0.15 * boost);
      if (a <= 0.02) return;
      const mx = (x0 + x1) / 2;
      const my = y + bend;
      c.strokeStyle = "rgba(205,255,250," + a.toFixed(3) + ")";
      c.lineWidth = 3 + 1.5 * boost;
      c.beginPath();
      c.moveTo(x0, y);
      c.quadraticCurveTo(mx, my, x1, y + bend * 0.4);
      c.stroke();
      // Arrow head at x1, pointing toward the funnel axis.
      const ang = Math.atan2(bend * 0.4 - bend, x1 - mx);
      const hl = 11 + 3 * boost;
      c.beginPath();
      c.moveTo(x1, y + bend * 0.4);
      c.lineTo(x1 - Math.cos(ang - 0.5) * hl, y + bend * 0.4 - Math.sin(ang - 0.5) * hl);
      c.moveTo(x1, y + bend * 0.4);
      c.lineTo(x1 - Math.cos(ang + 0.5) * hl, y + bend * 0.4 - Math.sin(ang + 0.5) * hl);
      c.stroke();
    };
    for (const y of [150, 270, 390]) {
      for (const side of [-1, 1] as const) {
        for (let n = 0; n < 2; n++) inward(side, y + (side === 1 ? 30 : 0), ((t * 0.55 + n / 2 + y * 0.001) % 1));
      }
    }
    c.restore();
  };

  /**
   * The River Dragon on patrol. k = 1 on patrol; on arrival k eases 0→1 as he swoops DOWN from the harmless background
   * flight path into the river patrol; on departure k eases 1→0 as he flies UP and away, back to the background.
   */
  const drawSkyDragonObstacle = (c: Ctx, g: Game, k = 1): void => {
    const t = g.time;
    const p = dragonNow();
    const bgX = g.dragonX;
    const bgY = 92 + Math.sin(g.time * 1.3) * 10;
    const x = bgX + (p.x - bgX) * k;
    const y = bgY + (p.y - bgY) * k;
    // Face the way he is flying: along his patrol sweep (or toward / away from the background slot).
    const sweep = g.dragonDef ? Math.cos((g.dragonClockMs / 1000) * (g.dragonDef.freqX ?? 0) + (g.dragonDef.phaseX ?? 0)) : 1;
    const dir: 1 | -1 = k < 0.999 ? (p.x >= bgX ? 1 : -1) : sweep >= 0 ? 1 : -1;
    const scale = 1 + 0.35 * k;
    c.save();
    c.globalCompositeOperation = "lighter";
    const pulse = 0.5 + Math.sin(t * 3) * 0.12;
    const aura = c.createRadialGradient(x, y, 10, x, y, SKY_DRAGON.rx + 34);
    aura.addColorStop(0, "rgba(255,200,110," + (0.22 * pulse + 0.08).toFixed(3) + ")");
    aura.addColorStop(0.7, "rgba(255,150,70,0.08)");
    aura.addColorStop(1, "rgba(255,120,60,0)");
    c.fillStyle = aura;
    c.beginPath();
    c.ellipse(x, y, SKY_DRAGON.rx + 34, SKY_DRAGON.ry + 34, 0, 0, Math.PI * 2);
    c.fill();
    c.restore();
    // wing-shield aura ring
    c.save();
    c.strokeStyle = "rgba(255,214,130," + (0.55 + pulse * 0.3).toFixed(3) + ")";
    c.lineWidth = 2;
    c.setLineDash([8, 7]);
    c.lineDashOffset = -t * 24;
    c.beginPath();
    c.ellipse(x, y, SKY_DRAGON.rx + 12, SKY_DRAGON.ry + 12, 0, 0, Math.PI * 2);
    c.stroke();
    c.restore();
    c.save();
    c.translate(x, y + 6 * k);
    c.scale(scale, scale);
    drawDragon(c, 0, 0, t * 1.15, dir);
    c.restore();
  };

  const RAIN_N = 100;
  const rainPool = new Float32Array(RAIN_N * 4); // x0, y0, speed, layer(0 far / 1 near)
  for (let i = 0; i < RAIN_N; i++) {
    rainPool[i * 4] = hash01(i * 3 + 1);
    rainPool[i * 4 + 1] = hash01(i * 7 + 2);
    rainPool[i * 4 + 2] = 900 + hash01(i * 5) * 500;
    rainPool[i * 4 + 3] = i % 3 === 0 ? 1 : 0;
  }
  const drawAtmosphere = (c: Ctx, g: Game, w: number, h: number): void => {
    if (g.weather !== "storm") return;
    const k = h / 390;
    const spanX = w + 200;
    const spanY = h + 40;
    const drift = g.time * 260 + g.cam * 0.3;
    c.save();
    // Rain surges in on arrival (heavier during the showcase) and clears out on departure.
    c.globalAlpha = Math.min(1, effectVis("heavy_storm") * (1 + 0.5 * showcaseBoost("heavy_storm")));
    c.lineCap = "round";
    for (let layer = 0; layer < 2; layer++) {
      const len = (layer === 0 ? 13 : 22) * k;
      const dx = (layer === 0 ? 5 : 8.5) * k;
      c.strokeStyle = layer === 0 ? "rgba(190,215,255,0.32)" : "rgba(210,228,255,0.62)";
      c.lineWidth = (layer === 0 ? 0.9 : 1.5) * k;
      c.beginPath();
      for (let i = 0; i < RAIN_N; i++) {
        if (rainPool[i * 4 + 3] !== layer) continue;
        const x0 = (((rainPool[i * 4] as number) * spanX - drift) % spanX + spanX) % spanX - 100;
        const y0 = (((rainPool[i * 4 + 1] as number) * h + g.time * (rainPool[i * 4 + 2] as number)) % spanY) - 20;
        c.moveTo(x0, y0);
        c.lineTo(x0 - dx, y0 + len);
      }
      c.stroke();
    }
    c.restore();
  };

  let puffSprite: HTMLCanvasElement | null = null;
  let rimSprite: HTMLCanvasElement | null = null;
  const makePuff = (inner: string, mid: string, outer: string): HTMLCanvasElement => {
    const s = document.createElement("canvas");
    s.width = 256;
    s.height = 256;
    const sc = s.getContext("2d");
    if (sc) {
      const grad = sc.createRadialGradient(128, 128, 4, 128, 128, 126);
      grad.addColorStop(0, inner);
      grad.addColorStop(0.55, mid);
      grad.addColorStop(1, outer);
      sc.fillStyle = grad;
      sc.fillRect(0, 0, 256, 256);
    }
    return s;
  };
  const getPuff = (): HTMLCanvasElement => (puffSprite = puffSprite ?? makePuff("rgba(252,252,255,1)", "rgba(236,232,255,0.8)", "rgba(214,208,250,0)"));
  const getRim = (): HTMLCanvasElement => (rimSprite = rimSprite ?? makePuff("rgba(214,190,255,0.95)", "rgba(186,176,255,0.45)", "rgba(170,164,255,0)"));
  let shadeSprite: HTMLCanvasElement | null = null;
  const getShade = (): HTMLCanvasElement => (shadeSprite = shadeSprite ?? makePuff("rgba(150,146,206,0.9)", "rgba(160,156,214,0.45)", "rgba(160,156,214,0)"));
  const fogBanks = new Map<string, HTMLCanvasElement>();
  const FOG_PAD = 420;
  const getFogBank = (team: TeamId, dense: boolean): HTMLCanvasElement => {
    const key = team + (dense ? "d" : "l");
    const hit = fogBanks.get(key);
    if (hit) return hit;
    const s = document.createElement("canvas");
    const W = WORLD_WIDTH + FOG_PAD * 2;
    const H = WORLD_HEIGHT + 200;
    s.width = W;
    s.height = H;
    const sc = s.getContext("2d");
    if (sc) {
      sc.translate(FOG_PAD, 200);
      const edge = team === "A" ? RIVER.x0 + 10 : RIVER.x1 - 10;
      const dir = team === "A" ? 1 : -1;
      const outer = team === "A" ? -FOG_PAD : WORLD_WIDTH + FOG_PAD;
      const puff = getPuff();
      const rim = getRim();
      const shade = getShade();
      const alpha = dense ? 1 : 0.4;
      const x0 = team === "A" ? outer : edge - 150;
      const x1 = team === "A" ? edge + 150 : outer;
      // base wash: enemy view is fully solid from the outer edge until just before the river boundary;
      // defender view is a light translucent silver-lavender veil.
      const gFrom = team === "A" ? edge - (dense ? 170 : 140) : edge + (dense ? 170 : 140);
      const gTo = team === "A" ? edge + (dense ? 40 : 90) : edge - (dense ? 40 : 90);
      const grad = sc.createLinearGradient(gFrom, 0, gTo, 0);
      if (dense) {
        grad.addColorStop(0, "rgba(214,212,244,1)");
        grad.addColorStop(0.55, "rgba(214,212,244,1)");
        grad.addColorStop(0.8, "rgba(220,216,246,0.55)");
        grad.addColorStop(1, "rgba(222,218,248,0)");
      } else {
        grad.addColorStop(0, "rgba(236,234,252,1)");
        grad.addColorStop(0.7, "rgba(232,230,250,0.9)");
        grad.addColorStop(1, "rgba(228,226,248,0)");
      }
      sc.globalAlpha = alpha;
      sc.fillStyle = grad;
      sc.fillRect(x0, -200, x1 - x0, H);
      // shaded undersides first (gives billows depth), then bright moonlit highlights
      for (let i = 0; i < 40; i++) {
        const fx = hash01(i * 17 + (team === "A" ? 3 : 71));
        const fy = hash01(i * 29 + (team === "A" ? 5 : 83));
        const span = Math.abs(edge - outer) - 120;
        const x = team === "A" ? outer + fx * span : outer - fx * span;
        const y = -180 + fy * (WORLD_HEIGHT + 220);
        const r = 110 + hash01(i * 7 + 1) * 120;
        sc.globalAlpha = alpha * (dense ? 0.55 : 0.35);
        sc.drawImage(shade, x - r, y - r * 0.75 + r * 0.28, r * 2, r * 1.5);
        sc.globalAlpha = alpha * (0.7 + hash01(i * 11) * 0.3);
        sc.drawImage(puff, x - r, y - r * 0.75, r * 2, r * 1.5);
      }
      // organic river-facing boundary: overlapping curved lobes with lavender rim glow
      for (let k = 0; k < 18; k++) {
        const y = -190 + k * ((WORLD_HEIGHT + 230) / 17);
        const wob = (hash01(k * 13 + (team === "A" ? 2 : 47)) - 0.5) * 150 + Math.sin(k * 1.7 + (team === "A" ? 0 : 2)) * 40;
        const x = edge + dir * wob;
        const r = 80 + hash01(k * 23 + 9) * 70;
        sc.globalAlpha = alpha * (dense ? 0.95 : 0.8);
        sc.drawImage(puff, x - r, y - r * 0.8, r * 2, r * 1.6);
        sc.globalAlpha = alpha * 0.45;
        sc.drawImage(rim, x + dir * r * 0.35 - r, y - r * 0.8, r * 2, r * 1.6);
        const r2 = r * 0.55;
        const y2 = y + (hash01(k * 31) - 0.5) * 60;
        const x2 = x + dir * (r * 0.5 + hash01(k * 41) * 40);
        sc.globalAlpha = alpha * 0.75;
        sc.drawImage(puff, x2 - r2, y2 - r2, r2 * 2, r2 * 2);
      }
      if (dense) {
        // guarantee a 100% solid core: re-fill the interior opaquely, stopping short of the billowed boundary
        const coreEnd = edge - dir * 150;
        sc.globalCompositeOperation = "source-over";
        sc.globalAlpha = 1;
        const cg = sc.createLinearGradient(coreEnd, 0, coreEnd + dir * 90, 0);
        cg.addColorStop(0, "rgba(222,220,246,1)");
        cg.addColorStop(1, "rgba(222,220,246,0)");
        sc.fillStyle = cg;
        sc.fillStyle = "rgba(222,220,246,1)";
        if (team === "A") sc.fillRect(outer, -200, coreEnd - outer, H);
        else sc.fillRect(coreEnd, -200, outer - coreEnd, H);
        sc.fillStyle = cg;
        if (team === "A") sc.fillRect(coreEnd, -200, 90, H);
        else sc.fillRect(coreEnd - 90, -200, 90, H);
        // soft moonlit billow texture on top of the solid core (still opaque)
        for (let i = 0; i < 34; i++) {
          const fx = hash01(i * 19 + (team === "A" ? 9 : 53));
          const fy = hash01(i * 31 + (team === "A" ? 7 : 61));
          const span = Math.abs(coreEnd - outer) - 60;
          const x = team === "A" ? outer + fx * span : outer - fx * span;
          const y = -180 + fy * (WORLD_HEIGHT + 220);
          const r = 100 + hash01(i * 5 + 2) * 110;
          sc.globalAlpha = 0.5;
          sc.drawImage(shade, x - r, y - r * 0.7 + r * 0.3, r * 2, r * 1.4);
          sc.globalAlpha = 0.75;
          sc.drawImage(puff, x - r, y - r * 0.7, r * 2, r * 1.4);
        }
      }
    }
    fogBanks.set(key, s);
    return s;
  };
  const drawArcaneMist = (c: Ctx, g: Game): void => {
    const view: TeamId = fogViewRef.current ?? g.active;
    for (const t of ["A", "B"] as const) {
      if (!g.mistShown[t]) continue;
      // Billows IN from the castle's outer edge on arrival, drifts back out and dissolves on departure.
      // On KO game-over, smoothly animate/billow the mist out over 0.45s with no announcement before the earthquake + dragon attack!
      const koU = g.finale ? Math.min(1, Math.max(0, g.finale.t / 0.45)) : 0;
      const koFade = g.finale ? 1 - koU * koU * (3 - 2 * koU) : 1;
      const vis = effectVis("mist", t) * koFade;
      if (vis <= 0.001) continue;
      const dense = view !== t;
      const bank = getFogBank(t, dense);
      const slide = (1 - vis) * 420 * (t === "A" ? -1 : 1);
      const drift = Math.sin(g.time * 0.35 + (t === "A" ? 0 : 1.3)) * 14 + slide;
      const bob = Math.sin(g.time * 0.5 + 2) * 5;
      c.save();
      c.globalAlpha = (dense ? 1 : 0.95) * vis;
      c.drawImage(bank, -FOG_PAD + drift, -200 + bob);
      const edge = t === "A" ? RIVER.x0 : RIVER.x1;
      const outer = t === "A" ? -FOG_PAD : WORLD_WIDTH + FOG_PAD;
      const puff = getPuff();
      for (let i = 0; i < 10; i++) {
        const ph = g.time * (0.12 + i * 0.015) + i * 2.1;
        const fx = hash01(i * 19 + (t === "A" ? 1 : 59));
        const x = outer + (edge - outer) * fx + Math.sin(ph) * 26;
        const y = -60 + hash01(i * 37 + 4) * (WORLD_HEIGHT + 40) + Math.cos(ph * 0.7) * 10;
        const r = 90 + hash01(i * 5) * 70;
        c.globalAlpha = (dense ? 0.45 : 0.2) * (0.6 + 0.4 * Math.sin(ph)) * vis;
        c.drawImage(i % 3 === 0 ? getRim() : puff, x + slide - r, y - r * 0.7, r * 2, r * 1.4);
      }
      c.restore();
    }
  };

  const easeOutCubic = (k: number): number => 1 - Math.pow(1 - Math.min(1, Math.max(0, k)), 3);
  const drawHazards = (c: Ctx, g: Game): void => {
    if (g.hazards.vortex) {
      // Spins UP out of the river on arrival; unwinds back DOWN into the river on departure.
      const k = effectVis("tornado");
      // 3D illusion: the back half of the whirl (projectile, ribbon, debris) is drawn BEHIND the funnel.
      drawSwirlFx(c, g, "back");
      drawProjectile(c, g, "back");
      c.save();
      c.globalAlpha = Math.max(0.05, k);
      c.translate(VORTEX.cx, RIVER.surfaceY);
      c.scale(0.55 + 0.45 * k, Math.max(0.04, k));
      c.translate(-VORTEX.cx, -RIVER.surfaceY);
      drawVortex(c, g);
      c.restore();
      drawSwirlFx(c, g, "front");
    }
    if (g.retaliation) drawRetaliation(c, g);
    else if (g.hazards.skyDragon) {
      const k = effectVis("dragon");
      c.save();
      c.globalAlpha = Math.max(0, Math.min(1, 0.25 + k));
      drawSkyDragonObstacle(c, g, k);
      c.restore();
    }
  };

  /** Current interpolated projectile position + its source frame (null when nothing is flying). */
  const flightPos = (g: Game): { x: number; y: number; a: FlightFrame; ft: number; i: number } | null => {
    if (g.phase !== "flight" || !g.flight) return null;
    const frames = g.flight.frames;
    const ft = Math.min(g.flightT, frames.length - 1);
    const i = Math.floor(ft);
    const a = frames[i];
    const b = frames[Math.min(i + 1, frames.length - 1)];
    if (!a || !b) return null;
    const k = ft - i;
    return { x: a.x + (b.x - a.x) * k, y: a.y + (b.y - a.y) * k, a, ft, i };
  };

  /** Wispy wind ribbon + spinning leaves/debris while the tornado holds a shot, split into back / front layers. */
  const drawSwirlFx = (c: Ctx, g: Game, layer: "back" | "front"): void => {
    const cur = flightPos(g);
    if (!cur || !g.flight) return;
    const frames = g.flight.frames;
    const inSwirl = cur.a.depth !== undefined;
    const lastSwirl = g.flight.ejectIdx > 0 ? g.flight.ejectIdx - 1 : -1;
    const after = lastSwirl >= 0 && cur.i > lastSwirl ? (cur.i - lastSwirl) / 60 : 0;
    if (!inSwirl && (after <= 0 || after > 0.45)) return;
    const fade = inSwirl ? 1 : 1 - after / 0.45;
    c.save();
    c.lineCap = "round";
    // Ribbon: the last ~18 swirl frames, each segment on the layer of its own depth.
    const end = inSwirl ? cur.i : lastSwirl;
    for (let j = Math.max(1, end - 44); j <= end; j++) {
      const p0 = frames[j - 1];
      const p1 = frames[j];
      if (!p0 || !p1 || p1.depth === undefined || p0.depth === undefined) continue;
      if ((p1.depth < 0) !== (layer === "back")) continue;
      const age = (end - j) / 44;
      const z = (p1.depth + 1) / 2;
      // Warm ribbon in the projectile's own colour so the captured shot's circle reads clearly against the cool funnel:
      // bright + thick in front, thin + dim behind.
      const a = (1 - age) * (0.18 + 0.8 * z) * fade;
      const w = (1.2 + 5 * z) * (1 - age * 0.55);
      c.strokeStyle = "rgba(255,196,110," + (a * 0.35).toFixed(3) + ")";
      c.lineWidth = w * 2.6;
      c.beginPath();
      c.moveTo(p0.x, p0.y);
      c.lineTo(p1.x, p1.y);
      c.stroke();
      c.strokeStyle = "rgba(255,244,214," + a.toFixed(3) + ")";
      c.lineWidth = w;
      c.stroke();
    }
    // Debris: leaves orbiting the funnel axis around the captured shot's height.
    const theta = cur.a.theta ?? 0;
    const R = vortexHalfWidth(cur.y) * 0.9;
    for (let n = 0; n < 7; n++) {
      const th = theta * (1.15 + n * 0.04) + (n * Math.PI * 2) / 7 + g.time * 2.2;
      const depth = Math.cos(th);
      if ((depth < 0) !== (layer === "back")) continue;
      const z = (depth + 1) / 2;
      const x = VORTEX.cx + Math.sin(th) * R * (0.8 + 0.25 * Math.sin(n * 1.7));
      const y = cur.y + Math.sin(th * 0.5 + n) * 26 + (n - 3) * 7;
      c.save();
      c.globalAlpha = (0.35 + 0.6 * z) * fade;
      c.translate(x, y);
      c.rotate(th * 2 + n);
      const sz = 2.4 + 2.6 * z;
      c.fillStyle = n % 3 === 0 ? "#B4874E" : n % 3 === 1 ? "#7FB069" : "#D9C27A";
      c.beginPath();
      c.ellipse(0, 0, sz * 1.6, sz * 0.7, 0, 0, Math.PI * 2);
      c.fill();
      c.restore();
    }
    c.restore();
  };

  const easeIO = (k: number): number => (k < 0.5 ? 2 * k * k : 1 - Math.pow(-2 * k + 2, 2) / 2);

  const drawRetaliation = (c: Ctx, g: Game): void => {
    const r = g.retaliation;
    if (!r) return;
    const tgt = retalTarget(g, r.shooter);
    const castle = g.world.castles[r.shooter];
    const ix = castle.keep.x + KEEP_W / 2;
    const iy = castle.keep.y + 40;
    let x = tgt.x;
    let y = tgt.y;
    let dir: 1 | -1 = r.shooter === "A" ? -1 : 1;
    let alpha = 1;
    if (r.t < 1.1) {
      const k = easeIO(r.t / 1.1);
      x = r.fromX + (tgt.x - r.fromX) * k;
      y = r.fromY + (tgt.y - r.fromY) * k - Math.sin(k * Math.PI) * 70;
    } else if (r.t < 1.9) {
      y = tgt.y + Math.sin((r.t - 1.1) * 9) * 3;
    } else {
      const k = (r.t - 1.9) / 0.9;
      const away: 1 | -1 = r.shooter === "A" ? -1 : 1;
      x = tgt.x + away * k * 900;
      y = tgt.y - k * 420;
      dir = away;
      alpha = Math.max(0, 1 - k);
    }
    if (r.fired && r.t < 1.35) {
      const mx = x + dir * 60;
      c.save();
      c.globalCompositeOperation = "lighter";
      const grd = c.createLinearGradient(mx, y, ix, iy);
      grd.addColorStop(0, "rgba(255,240,170,0.9)");
      grd.addColorStop(1, "rgba(255,90,30,0.5)");
      c.strokeStyle = grd;
      c.lineWidth = 14 + Math.sin(g.time * 30) * 3;
      c.lineCap = "round";
      c.beginPath();
      c.moveTo(mx, y);
      c.lineTo(ix, iy);
      c.stroke();
      c.restore();
    }
    c.save();
    c.globalAlpha = alpha;
    c.globalCompositeOperation = "lighter";
    const aura = c.createRadialGradient(x, y, 8, x, y, 90);
    aura.addColorStop(0, "rgba(255,80,40,0.35)");
    aura.addColorStop(1, "rgba(255,60,30,0)");
    c.fillStyle = aura;
    c.beginPath();
    c.arc(x, y, 90, 0, Math.PI * 2);
    c.fill();
    c.restore();
    c.save();
    c.globalAlpha = alpha;
    c.translate(x, y);
    c.scale(1.35, 1.35);
    drawDragon(c, 0, 0, g.time * 1.6, dir);
    c.restore();
  };

  const drawProps = (c: Ctx, g: Game, part: "all" | "static" | "live" = "all"): void => {
    if (part !== "live") drawPropsStatic(c, g);
    if (part === "static") return;
    drawPropsLive(c, g);
  };

  const drawPropsStatic = (c: Ctx, g: Game): void => {
    const cfg = g.world.config;
    type TreeSpot = { d: number; h: number };
    const sideA: readonly TreeSpot[] = [
      { d: 36, h: 62 },
      { d: 78, h: 46 },
      { d: cfg.A.inset + KEEP_W + 135, h: 40 },
      { d: 960, h: 52 },
      { d: 1010, h: 38 },
    ];
    const sideB: readonly TreeSpot[] = [
      { d: 40, h: 58 },
      { d: 84, h: 44 },
      { d: cfg.B.inset + KEEP_W + 140, h: 50 },
      { d: 950, h: 42 },
      { d: 1005, h: 56 },
    ];
    sideA.forEach((p, i) => {
      if (p.d > RIVER.x0 - 40) return;
      drawCypress(c, g, p.d, p.h, i * 1.7 + 1);
    });
    sideB.forEach((p, i) => {
      const x = WORLD_WIDTH - p.d;
      if (x < RIVER.x1 + 40) return;
      drawCypress(c, g, x, p.h, i * 2.3 + 9);
    });
  };

  const drawBarricades = (c: Ctx, g: Game): void => {
    for (const team of ["A", "B"] as const) {
      if (!g.barricadeIntact[team]) continue;
      const r = barricadeRect(g.world.castles[team]);
      const img = castleImg.current;
      // soft ground shadow
      c.fillStyle = "rgba(6,14,14,0.35)";
      c.beginPath();
      c.ellipse(r.x + r.w / 2, r.y + r.h - 1, r.w * 0.62, 4, 0, 0, Math.PI * 2);
      c.fill();
      drawTile(c, img, SPR.fence, r.x, r.y, r.w, r.h, team === "B");
    }
  };

  const drawPropsLive = (c: Ctx, g: Game): void => {
    drawBarricades(c, g);
    // ── seeded hillside campfires / torches, grounded on the slope ──
    const fr = new Rng((g.seed ^ 0x0ca3f17e) >>> 0);
    fr.next();
    const count = 3 + fr.int(0, 2);
    for (let i = 0; i < count; i++) {
      const left = i % 2 === 0 ? fr.next() < 0.7 : fr.next() < 0.3;
      const cs = g.world.castles[left ? "A" : "B"];
      const slopeStart = (left ? cs.keep.x : WORLD_WIDTH - (cs.keep.x + KEEP_W)) + KEEP_W + PLATEAU_MARGIN + 30;
      const slopeEnd = (left ? RIVER.x0 : WORLD_WIDTH - RIVER.x1) - 70;
      const d = slopeStart + fr.next() * Math.max(20, slopeEnd - slopeStart);
      const x = left ? d : WORLD_WIDTH - d;
      const gy = g.world.getTerrainY(x);
      const torch = fr.next() < 0.45;
      const s = 6 + fr.next() * 2.5;
      // warm glow pool on the grass
      c.save();
      c.globalCompositeOperation = "lighter";
      const glow = c.createRadialGradient(x, gy - 4, 2, x, gy - 4, 46);
      glow.addColorStop(0, "rgba(255,170,70,0.32)");
      glow.addColorStop(1, "rgba(255,120,40,0)");
      c.fillStyle = glow;
      c.beginPath();
      c.ellipse(x, gy - 2, 46, 16, 0, 0, Math.PI * 2);
      c.fill();
      c.restore();
      if (torch) {
        c.fillStyle = "#4A3322";
        c.fillRect(x - 1.8, gy - 22, 3.6, 22);
        c.fillStyle = "#2A2320";
        c.fillRect(x - 4, gy - 24, 8, 4);
        drawOrganicFlame(c, x, gy - 25, s, g.time, x * 0.07);
      } else {
        // small stone ring with embers
        c.fillStyle = "rgba(255,120,40,0.55)";
        c.beginPath();
        c.ellipse(x, gy - 1, 9, 3, 0, 0, Math.PI * 2);
        c.fill();
        for (let k = 0; k < 6; k++) {
          const a = (k / 6) * Math.PI * 2;
          c.fillStyle = k % 2 ? "#4A4340" : "#5A524E";
          c.beginPath();
          c.ellipse(x + Math.cos(a) * 10, gy - 1 + Math.sin(a) * 3, 3.4, 2.4, 0, 0, Math.PI * 2);
          c.fill();
        }
        c.strokeStyle = "#3A2A1E";
        c.lineWidth = 2;
        c.beginPath(); c.moveTo(x - 6, gy - 1); c.lineTo(x + 5, gy - 4); c.stroke();
        c.beginPath(); c.moveTo(x - 4, gy - 4); c.lineTo(x + 6, gy - 1); c.stroke();
        drawOrganicFlame(c, x, gy - 3, s + 1, g.time, x * 0.07);
      }
    }
  };

  /** Tumbling stone bricks, roof tiles & wooden timbers blown out of the exploding castle. */
  const drawFinaleDebris = (c: Ctx, g: Game): void => {
    const fin = g.finale;
    if (!fin || fin.debris.length === 0) return;
    c.save();
    for (const d of fin.debris) {
      const k = d.life / d.maxLife;
      const alpha = k < 0.72 ? 1 : Math.max(0, 1 - (k - 0.72) / 0.28);
      if (alpha <= 0.01) continue;
      c.save();
      c.globalAlpha = alpha;
      c.translate(d.x, d.y);
      c.rotate(d.rot);
      c.fillStyle = d.color;
      c.strokeStyle = OUTLINE;
      c.lineWidth = 1.6;
      if (d.kind === "roof") {
        c.beginPath();
        c.moveTo(-d.w * 0.55, d.h * 0.45);
        c.lineTo(0, -d.h * 0.55);
        c.lineTo(d.w * 0.55, d.h * 0.45);
        c.closePath();
        c.fill();
        c.stroke();
      } else {
        c.beginPath();
        c.rect(-d.w / 2, -d.h / 2, d.w, d.h);
        c.fill();
        c.stroke();
      }
      c.restore();
    }
    c.restore();
  };

  /** Giant glowing Victory Dragon swooping in, charging molten plasma, and blasting the defeated castle with firebreath! */
  const drawVictoryFinale = (c: Ctx, g: Game): void => {
    const fin = g.finale;
    if (!fin) return;
    const ft = fin.t - fin.stage0Dur;
    if (ft < 0) return;
    const pose = finaleDragonPose(fin);
    if (pose.alpha <= 0.01) return;

    const cs = g.world.castles[fin.loser];
    const cx = cs.keep.x + KEEP_W / 2;
    const mouthX = pose.x + pose.dir * 74;
    const mouthY = pose.y - 11;

    // 0. High-speed rushing wind streaks & shockwave rings while the dragon charges across the valley!
    if (ft >= 0 && ft < 1.85) {
      const wk = Math.min(1, ft / 0.18) * (ft > 1.55 ? Math.max(0, 1 - (ft - 1.55) / 0.3) : 1);
      c.save();
      c.globalCompositeOperation = "lighter";
      c.lineCap = "round";
      for (let i = 0; i < 16; i++) {
        const ph = (g.time * (2.6 + (i % 4) * 0.5) + i * 0.23) % 1;
        const rx = pose.x + pose.dir * (110 - ph * 520);
        const ry = pose.y + ((i % 9) - 4) * 26 + Math.sin(i * 3.1 + g.time * 8) * 8;
        const len = 64 + (i % 5) * 32;
        const alpha = Math.sin(ph * Math.PI) * 0.42 * wk;
        c.strokeStyle = i % 4 === 0 ? "rgba(255,224,148," + alpha.toFixed(3) + ")" : "rgba(210,235,255," + alpha.toFixed(3) + ")";
        c.lineWidth = i % 3 === 0 ? 3.2 : 1.8;
        c.beginPath();
        c.moveTo(rx, ry);
        c.lineTo(rx - pose.dir * len, ry);
        c.stroke();
      }
      // Expanding aerodynamic pressure rings peeling off the dragon's chest.
      for (let r = 0; r < 2; r++) {
        const rp = (g.time * 2.8 + r * 0.5) % 1;
        const rx = pose.x + pose.dir * (38 - rp * 110);
        const radY = 26 + rp * 54;
        const radX = 10 + rp * 18;
        c.strokeStyle = "rgba(230,242,255," + ((1 - rp) * 0.35 * wk).toFixed(3) + ")";
        c.lineWidth = 2.4 * (1 - rp) + 0.6;
        c.beginPath();
        c.ellipse(rx, pose.y, radX, radY, 0, 0, Math.PI * 2);
        c.stroke();
      }
      c.restore();
    }

    // 1. Stage 2: Colossal roaring molten firebreath cone blasting straight down onto the castle!
    if (ft >= 2.05 && ft < 3.78) {
      const bk = Math.min(1, (ft - 2.05) / 0.14);
      const fadeOut = ft > 3.6 ? Math.max(0, 1 - (ft - 3.6) / 0.18) : 1;
      const a = bk * fadeOut;
      const targetX = cx + Math.sin(g.time * 18) * 22;
      const targetY = cs.baseY - 22;
      const dx = targetX - mouthX;
      const dy = targetY - mouthY;
      const len = Math.hypot(dx, dy) || 1;
      const px = -dy / len;
      const py = dx / len;
      const flick = 1 + Math.sin(g.time * 42) * 0.11 + Math.sin(g.time * 67) * 0.07;

      c.save();
      c.globalCompositeOperation = "lighter";
      c.globalAlpha = a;

      // Wide outer crimson-orange roaring fire cone.
      const drawCone = (wStart: number, wEnd: number, c0: string, c1: string, c2: string): void => {
        const grd = c.createLinearGradient(mouthX, mouthY, targetX, targetY);
        grd.addColorStop(0, c0);
        grd.addColorStop(0.55, c1);
        grd.addColorStop(1, c2);
        c.fillStyle = grd;
        c.beginPath();
        c.moveTo(mouthX + px * wStart, mouthY + py * wStart);
        c.lineTo(targetX + px * wEnd * flick, targetY + py * wEnd * flick);
        c.lineTo(targetX - px * wEnd * flick, targetY - py * wEnd * flick);
        c.lineTo(mouthX - px * wStart, mouthY - py * wStart);
        c.closePath();
        c.fill();
      };
      drawCone(22, 152, "rgba(255,140,30,0.8)", "rgba(245,62,18,0.74)", "rgba(220,36,12,0.22)");
      drawCone(13, 94, "rgba(255,220,90,0.95)", "rgba(255,126,28,0.9)", "rgba(255,70,18,0.46)");
      drawCone(6, 42, "rgba(255,255,235,0.99)", "rgba(255,240,155,0.94)", "rgba(255,190,75,0.6)");

      // Molten inferno impact glow bathing the castle walls & towers.
      softGlow(c, cx, cs.keep.y + 30, 195 * flick, "255,105,28", 0.78 * a);
      softGlow(c, cx, cs.battlement.y + 10, 125 * flick, "255,225,115", 0.72 * a);
      c.restore();
    }

    // 2. Hailing firebreath meteors streaking across both towers & keep.
    if (fin.meteors.length > 0) {
      for (const m of fin.meteors) {
        drawDragonFireball(c, m.x, m.y, m.vx, m.vy, g.time);
      }
    }

    // 3. Giant glowing Victory Dragon (~2.2× scale for commanding presence!).
    c.save();
    c.globalAlpha = pose.alpha;
    c.globalCompositeOperation = "lighter";
    const auraR = ft >= 2.05 && ft < 3.65 ? 195 : 150;
    softGlow(c, pose.x, pose.y, auraR, "255,130,40", 0.48);
    softGlow(c, pose.x, pose.y, auraR * 0.55, "255,220,120", 0.38);
    c.restore();

    c.save();
    c.globalAlpha = pose.alpha;
    c.translate(pose.x, pose.y);
    c.rotate(pose.tilt);
    c.scale(2.2, 2.2);
    drawDragon(c, 0, 0, g.time * (ft < 1.75 ? 2.45 : ft < 3.65 ? 2.15 : 1.65), pose.dir);
    c.restore();

    // 4. Jaw fire plasma core charging continuously DURING flight (ft 0..2.05s) and blazing through firebreath (ft 2.05..3.7s)!
    if (ft >= 0 && ft < 3.72) {
      const charging = ft < 2.05;
      const ck = charging ? ft / 2.05 : 1;
      const pulse = 0.86 + 0.14 * Math.sin(g.time * (24 + ck * 14));
      c.save();
      c.globalCompositeOperation = "lighter";
      const coreR = (8 + ck * 34) * pulse;
      softGlow(c, mouthX, mouthY, coreR * 2.6, "255,110,25", 0.78);
      softGlow(c, mouthX, mouthY, coreR * 1.5, "255,225,110", 0.92);
      c.fillStyle = "rgba(255,254,232,0.98)";
      c.beginPath();
      c.arc(mouthX, mouthY, coreR * 0.48, 0, Math.PI * 2);
      c.fill();

      if (charging) {
        for (let i = 0; i < 28; i++) {
          const ph = (g.time * (1.0 + (i % 5) * 0.18) + i * 0.17) % 1;
          const inv = 1 - ph;
          const ang = i * 2.39996 + g.time * (1.8 + ck * 2.8);
          const dist = inv * inv * (165 * (0.4 + 0.6 * ck));
          const ox = mouthX + Math.cos(ang) * dist;
          const oy = mouthY + Math.sin(ang) * dist;
          const tx = mouthX + Math.cos(ang - 0.15) * Math.min(180, dist + 28 * inv);
          const ty = mouthY + Math.sin(ang - 0.15) * Math.min(180, dist + 28 * inv);
          const a = Math.sin(ph * Math.PI) * (0.55 + 0.45 * ck);
          c.strokeStyle = i % 3 === 0 ? "rgba(255,250,190," + a.toFixed(3) + ")" : i % 3 === 1 ? "rgba(255,180,55," + a.toFixed(3) + ")" : "rgba(255,95,28," + a.toFixed(3) + ")";
          c.lineWidth = (1.6 + ck * 2.4) * inv + 0.8;
          c.lineCap = "round";
          c.beginPath();
          c.moveTo(tx, ty);
          c.lineTo(ox, oy);
          c.stroke();
          c.fillStyle = i % 2 === 0 ? "rgba(255,252,210," + a.toFixed(3) + ")" : "rgba(255,195,75," + a.toFixed(3) + ")";
          c.beginPath();
          c.arc(ox, oy, (1.8 + (i % 3) * 0.9) * (0.4 + 0.6 * ck), 0, Math.PI * 2);
          c.fill();
        }
      }
      c.restore();
    }
  };

  const drawCastle = (c: Ctx, g: Game, team: TeamId): void => {
    const img = castleImg.current;
    const cs = g.world.castles[team];
    const stage = damageStage(visualHp(team));
    const x0 = cs.keep.x;
    const base = cs.baseY;
    const T = 20;
    const fx = g.fx[team];
    const dir = cs.direction;

    // foundation shadow under the whole twin-tower footprint
    c.fillStyle = "rgba(20,36,24,0.22)";
    c.beginPath();
    c.ellipse(x0 + KEEP_W / 2, base + 3, KEEP_W * 0.54, 7, 0, 0, Math.PI * 2);
    c.fill();

    if (stage === "rubble") {
      drawRubble(c, g, team);
      return;
    }

    const wallTile = (col: number, row: number, salt: number): number => {
      const r = hash01(col * 31 + row * 17 + salt + (team === "A" ? 1 : 99) + g.seed);
      if (stage === "cracked" && r < 0.16) return SPR.chipped;
      if (stage === "smoking" && r < 0.36) return SPR.chipped;
      if (stage === "burning") return r < 0.2 ? SPR.hole : r < 0.55 ? SPR.chipped : SPR.stone;
      return SPR.stone;
    };
    const battlementTile = (col: number): number => {
      if (stage === "cracked" && fx.notches.includes(col)) return SPR.battlementDamaged;
      if (stage === "smoking") return fx.notches.includes(col) || hash01(col * 11 + g.seed) < 0.35 ? SPR.battlementDamaged : SPR.battlement;
      if (stage === "burning") return fx.notches.includes(col) || hash01(col * 7 + g.seed) < 0.4 ? SPR.battlementBroken : SPR.battlementDamaged;
      return SPR.battlement;
    };

    // ── Center keep & portcullis gate (drawn first so towers overlap its edges) ──
    const cx0 = cs.centerX;
    const centerRows = Math.round(KEEP_H / T);
    const gateTop: readonly number[] = [SPR.gateTL, SPR.gateTM, SPR.gateTR];
    const gateBottom: readonly number[] = [SPR.gateBL, SPR.gateBM, SPR.gateBR];
    for (let row = 0; row < centerRows; row++) {
      for (let col = 0; col < 5; col++) {
        let idx = wallTile(col + 3, row, 7);
        if (col >= 1 && col <= 3 && row === centerRows - 2) idx = gateTop[col - 1] ?? SPR.stone;
        if (col >= 1 && col <= 3 && row === centerRows - 1) idx = gateBottom[col - 1] ?? SPR.stone;
        if ((col === 0 || col === 4) && row === 1 && stage !== "burning") idx = SPR.window;
        drawTile(c, img, idx, cx0 + col * T, cs.keep.y + row * T, T, T);
      }
    }
    for (let col = 0; col < 5; col++) drawTile(c, img, battlementTile(col + 3), cx0 + col * T, cs.battlement.y, T, BATTLEMENT_H);
    // 2 crest banners on the center keep, flanking the gate
    drawTile(c, img, team === "A" ? SPR.bannerRed : SPR.bannerGreen, cx0 + 8, cs.keep.y + 4, 26, 26);
    drawTile(c, img, team === "A" ? SPR.bannerRed : SPR.bannerGreen, cx0 + CENTER_W - 34, cs.keep.y + 4, 26, 26);

    // ── Towers ──
    const drawTower = (tx: number, salt: number): void => {
      const TT = TOWER_W / 3;
      const rows = Math.round(TOWER_H / TT);
      const wallTop = base - TOWER_H;
      for (let row = 0; row < rows; row++) {
        for (let col = 0; col < 3; col++) {
          let idx = wallTile(col, row, salt);
          if (col === 0) idx = stage === "burning" && hash01(row * 13 + salt) < 0.3 ? SPR.chipped : SPR.edgeL;
          if (col === 2) idx = stage === "burning" && hash01(row * 17 + salt) < 0.3 ? SPR.chipped : SPR.edgeR;
          if (col === 1 && row === rows - 3 && stage !== "burning") idx = SPR.window;
          drawTile(c, img, idx, tx + col * TT, wallTop + row * TT, TT, TT);
        }
      }
      const bY = towerRoofY(cs);
      // battlements slightly wider than the shaft
      for (let col = 0; col < 3; col++) drawTile(c, img, battlementTile(col + salt), tx - 3 + col * ((TOWER_W + 6) / 3), bY, (TOWER_W + 6) / 3, BATTLEMENT_H);
      // long vertical hanging banner
      drawTile(c, img, team === "A" ? SPR.longBannerRed : SPR.longBannerGreen, tx + TOWER_W / 2 - 16, wallTop + 34, 32, 64);
      // pointed terracotta roof (Kenney roof halves) sitting on the battlements
      const roofBottom = bY + 8;
      const roofTop = roofBottom - TOWER_ROOF_H;
      // Kenney roof slope + its mirror = symmetric pointed terracotta roof
      drawTile(c, img, SPR.roofPoint, tx - 8, roofTop, TOWER_W / 2 + 8, TOWER_ROOF_H, true);
      drawTile(c, img, SPR.roofPoint, tx + TOWER_W / 2, roofTop, TOWER_W / 2 + 8, TOWER_ROOF_H);
      // flag pole + flying team flag
      const poleX = tx + TOWER_W / 2;
      c.strokeStyle = OUTLINE;
      c.lineWidth = 2.2;
      c.beginPath();
      c.moveTo(poleX, roofTop + 6);
      c.lineTo(poleX, roofTop - 30);
      c.stroke();
      const windDir = g.wind >= 0 ? 1 : -1;
      const wave = Math.sin(g.time * 6 + salt) * 2;
      c.save();
      c.translate(poleX, roofTop - 30);
      c.scale(windDir, 1);
      c.beginPath();
      c.moveTo(0, 0);
      c.quadraticCurveTo(14, -3 + wave, 30, 2 + wave);
      c.lineTo(25, 8 + wave * 0.6);
      c.lineTo(30, 14 + wave);
      c.quadraticCurveTo(14, 13 - wave, 0, 16);
      c.closePath();
      outlined(c, TEAM_COLOR[team], 1.6);
      c.restore();
    };
    drawTower(cs.backTowerX, 1);
    drawTower(cs.frontTowerX, 4);

    // ── 2 glowing braziers flanking the gate, standing on the courtyard ground ──
    for (const bx of [cx0 + 14, cx0 + CENTER_W - 14]) {
      drawOrganicFlame(c, bx, base - 24, 8, g.time, bx * 0.1);
      c.beginPath();
      c.moveTo(bx - 7, base - 25);
      c.lineTo(bx + 7, base - 25);
      c.lineTo(bx + 4, base - 18);
      c.lineTo(bx - 4, base - 18);
      c.closePath();
      c.fillStyle = "#3B3330";
      c.fill();
      c.strokeStyle = "#1E1816";
      c.lineWidth = 1.5;
      c.stroke();
      c.fillStyle = "#2A2320";
      c.fillRect(bx - 1.5, base - 18, 3, 18);
    }
    void dir;
  };

  const drawRubble = (c: Ctx, g: Game, team: TeamId): void => {
    const img = castleImg.current;
    const cs = g.world.castles[team];
    const x0 = cs.keep.x;
    const base = cs.keep.y + KEEP_H;
    const t = Math.min(1, g.fx[team].rubbleT / 1.1);
    const ease = 1 - Math.pow(1 - t, 3);
    // Remaining broken twin-tower stumps & shattered center foundation across full KEEP_W (244px).
    for (let col = 0; col < 12; col++) {
      const isTowerStump = col < 3 || col >= 9;
      const baseHgt = isTowerStump ? 36 + hash01(col * 11 + g.seed) * 30 : 18 + hash01(col * 11 + g.seed) * 20;
      const hgt = baseHgt * (0.55 + 0.45 * ease);
      const cx = x0 + col * 20;
      c.save();
      c.beginPath();
      c.rect(cx, base - hgt, 22, hgt);
      c.clip();
      for (let row = 0; row < 4; row++) {
        drawTile(c, img, (col + row) % 2 === 0 ? SPR.hole : SPR.chipped, cx, base - (row + 1) * 20, 20, 20);
      }
      c.restore();
    }
    // Scattered fallen stone & broken terracotta roof chunks across the full ruined footprint.
    for (let i = 0; i < 24; i++) {
      const px = x0 - 28 + hash01(i * 5 + g.seed) * (KEEP_W + 56);
      const py = base - 4 - hash01(i * 9 + 3) * 26 * ease;
      const s = 9 + hash01(i * 3 + 7) * 15;
      c.save();
      c.translate(px, py + (1 - ease) * -55);
      c.rotate(hash01(i) * 3.5);
      c.beginPath();
      c.moveTo(-s / 2, s / 3);
      c.lineTo(-s / 3, -s / 2);
      c.lineTo(s / 3, -s / 2.5);
      c.lineTo(s / 2, s / 4);
      c.closePath();
      outlined(c, i % 5 === 0 ? "#B85335" : i % 3 === 0 ? "#7E9197" : "#A9BCC0", 1.8);
      c.restore();
    }
  };

  const drawCastleDamage = (c: Ctx, g: Game, team: TeamId): void => {
    const cs = g.world.castles[team];
    const hp = visualHp(team);
    const stage = damageStage(hp);
    if (stage === "intact") return;
    const fx = g.fx[team];
    const x0 = cs.keep.x;
    const top = cs.battlement.y;
    const towerTop = towerRoofY(cs);
    const base = cs.keep.y + KEEP_H;
    const dmg = 1 - hp / CASTLE_MAX_HP;
    c.save();
    // Clip to the exact stonework silhouette (both tall towers + center keep) so cracks climb up the towers too!
    c.beginPath();
    c.rect(cs.backTowerX, towerTop, TOWER_W, base - towerTop);
    c.rect(cs.frontTowerX, towerTop, TOWER_W, base - towerTop);
    c.rect(cs.centerX, top, CENTER_W, base - top);
    c.clip();
    // scorch marks
    for (const s of fx.scorch) {
      const sg = c.createRadialGradient(s.x, s.y, 1, s.x, s.y, s.r);
      sg.addColorStop(0, "rgba(30,22,18,0.62)");
      sg.addColorStop(0.6, "rgba(40,30,24,0.32)");
      sg.addColorStop(1, "rgba(40,30,24,0)");
      c.fillStyle = sg;
      c.beginPath();
      c.arc(s.x, s.y, s.r, 0, Math.PI * 2);
      c.fill();
    }
    // Progressive jagged stone cracks: 75% (cracked) -> light cracks, 50% (smoking) -> deeper/more cracks, 25% (burning) -> heavy cracks.
    const crackCount =
      stage === "rubble"
        ? 0
        : stage === "cracked"
          ? Math.max(3, Math.min(5, Math.ceil(fx.cracks) + 2))
          : stage === "smoking"
            ? Math.max(6, Math.min(9, Math.ceil(fx.cracks) + 4))
            : Math.max(9, Math.min(12, Math.ceil(fx.cracks) + 6));
    c.lineCap = "round";
    c.lineJoin = "round";
    for (let i = 0; i < crackCount; i++) {
      const seedN = i * 97 + g.seed + (team === "A" ? 0 : 500);
      // Place cracks across the tall back tower, tall front tower, and center keep.
      const zone = i % 3;
      const rx = zone === 0 ? cs.backTowerX : zone === 1 ? cs.frontTowerX : cs.centerX;
      const rw = zone === 2 ? CENTER_W : TOWER_W;
      const rTop = zone === 2 ? top + 12 : towerTop + 26;
      let x = rx + 10 + hash01(seedN) * (rw - 20);
      let y = rTop + hash01(seedN + 1) * (zone === 2 ? 36 : 86);
      const pts: Point[] = [{ x, y }];
      const segs = (stage === "cracked" ? 3 : 4) + Math.floor(hash01(seedN + 2) * 3);
      const lean = hash01(seedN + 3) < 0.5 ? -1 : 1;
      for (let k = 0; k < segs; k++) {
        x += lean * (k % 2 === 0 ? 1 : -0.6) * (6 + hash01(seedN + 10 + k) * 9);
        y += 9 + hash01(seedN + 20 + k) * 11;
        pts.push({ x, y });
      }
      c.strokeStyle = "rgba(245,245,240,0.52)";
      c.lineWidth = stage === "cracked" ? 3.8 : 4.8;
      c.beginPath();
      pts.forEach((p, k) => (k === 0 ? c.moveTo(p.x + 1.4, p.y) : c.lineTo(p.x + 1.4, p.y)));
      c.stroke();
      c.strokeStyle = "#2B2320";
      c.lineWidth = (stage === "cracked" ? 1.8 : 2.2) + dmg * 1.3;
      c.beginPath();
      pts.forEach((p, k) => (k === 0 ? c.moveTo(p.x, p.y) : c.lineTo(p.x, p.y)));
      c.stroke();
      // branch fissure
      const b = pts[Math.min(2, pts.length - 1)] ?? pts[0];
      if (b) {
        c.lineWidth = stage === "cracked" ? 1.4 : 1.9;
        c.beginPath();
        c.moveTo(b.x, b.y);
        c.lineTo(b.x + (hash01(seedN + 40) - 0.5) * 26, b.y + 8 + hash01(seedN + 41) * 10);
        c.stroke();
      }
    }
    // holes blown into the wall when burning
    if (stage === "burning") {
      for (let i = 0; i < 3; i++) {
        const hx = x0 + 24 + hash01(i * 13 + g.seed + (team === "A" ? 3 : 77)) * (KEEP_W - 48);
        const hy = cs.keep.y + 30 + hash01(i * 29 + g.seed) * 60;
        c.fillStyle = "#2A2320";
        c.beginPath();
        c.moveTo(hx - 11, hy);
        c.lineTo(hx - 6, hy - 9);
        c.lineTo(hx + 3, hy - 11);
        c.lineTo(hx + 12, hy - 3);
        c.lineTo(hx + 8, hy + 8);
        c.lineTo(hx - 4, hy + 9);
        c.closePath();
        c.fill();
        c.strokeStyle = "#5A4A42";
        c.lineWidth = 2;
        c.stroke();
      }
    }
    c.restore();

    // burning castle & smoking ruins: persistent roaring organic flames across the full castle footprint.
    if (stage === "burning" || stage === "rubble") {
      const spots =
        stage === "rubble"
          ? [x0 + 22, x0 + 62, x0 + 104, x0 + 144, x0 + 186, x0 + 222]
          : [x0 + 28, x0 + 78, x0 + 146, x0 + 206];
      spots.forEach((fxp, i) => {
        const fy = stage === "rubble" ? base - 16 - (i % 2) * 8 : base - 1;
        const fSize = stage === "rubble" ? 16 + (i % 3) * 4 : 13 + (i % 2) * 4;
        drawOrganicFlame(c, fxp, fy, fSize, g.time, i * 1.9 + (team === "A" ? 0 : 5));
      });
      if (stage === "burning") {
        drawOrganicFlame(c, x0 + 36, cs.keep.y + 36, 8, g.time, 3.3);
        drawOrganicFlame(c, x0 + KEEP_W - 36, cs.keep.y + 36, 8, g.time, 7.1);
      }
    }
  };

  const perchAura = (c: Ctx, x: number, y: number, g: Game, rx: number): void => {
    const pulse = 0.5 + Math.sin(g.time * 4) * 0.15;
    c.save();
    c.globalCompositeOperation = "lighter";
    const a = c.createRadialGradient(x, y - 6, 2, x, y - 6, rx);
    a.addColorStop(0, "rgba(255,214,90," + (0.32 * pulse + 0.12).toFixed(3) + ")");
    a.addColorStop(1, "rgba(255,214,90,0)");
    c.fillStyle = a;
    c.beginPath();
    c.ellipse(x, y - 6, rx, rx * 0.7, 0, 0, Math.PI * 2);
    c.fill();
    c.restore();
  };

  const drawSummonedDragon = (c: Ctx, g: Game, team: TeamId, recoil: number, charging: boolean): void => {
    const cs = g.world.castles[team];
    const dir = cs.direction;
    const o = stationOf(cs, "dragon_strike");
    const x = cs.centerX + CENTER_W / 2 - dir * recoil * 10;
    const y = o.y - 18 + Math.sin(g.time * 3) * 3;
    c.save();
    c.globalCompositeOperation = "lighter";
    const aura = c.createRadialGradient(x, y, 4, x, y, 60);
    aura.addColorStop(0, "rgba(255,170,70,0.35)");
    aura.addColorStop(1, "rgba(255,90,30,0)");
    c.fillStyle = aura;
    c.beginPath();
    c.arc(x, y, 60, 0, Math.PI * 2);
    c.fill();
    c.restore();
    c.save();
    c.translate(x, y);
    const tiltAim = g.active === team && g.phase !== "over" ? g.aim[team].angleDeg : 20;
    c.rotate(((-tiltAim * 0.3) * Math.PI) / 180 * dir);
    c.scale(1.15, 1.15);
    drawDragon(c, 0, 0, g.time * 1.2, dir);
    c.restore();
    // glowing open jaws
    const mx = x + dir * 40;
    const my = y - 12;
    const open = 3 + (charging ? 4 : 1.5) + Math.sin(g.time * 8) * 0.8;
    c.save();
    c.globalCompositeOperation = "lighter";
    const jaw = c.createRadialGradient(mx, my, 1, mx, my, 12 + open * 2);
    jaw.addColorStop(0, "rgba(255,240,180,0.95)");
    jaw.addColorStop(0.5, "rgba(255,140,40,0.6)");
    jaw.addColorStop(1, "rgba(255,80,20,0)");
    c.fillStyle = jaw;
    c.beginPath();
    c.arc(mx, my, 12 + open * 2, 0, Math.PI * 2);
    c.fill();
    c.restore();
    if (charging) {
      const pulse = 0.75 + 0.25 * Math.sin(g.time * 10);
      c.save();
      c.globalCompositeOperation = "lighter";
      const br = c.createRadialGradient(mx + dir * 14, my + 3, 1, mx + dir * 14, my + 3, 16 * pulse);
      br.addColorStop(0, "rgba(255,250,210,0.95)");
      br.addColorStop(0.45, "rgba(255,150,40,0.7)");
      br.addColorStop(1, "rgba(255,60,10,0)");
      c.fillStyle = br;
      c.beginPath();
      c.arc(mx + dir * 14, my + 3, 16 * pulse, 0, Math.PI * 2);
      c.fill();
      c.restore();
    }
  };

  const drawCrew = (c: Ctx, g: Game, team: TeamId): void => {
    const cs = g.world.castles[team];
    const stage = damageStage(visualHp(team));
    const face = cs.direction;
    const isActive = g.active === team && g.phase !== "over";
    const weapon = g.weapons[team];
    const aim = g.aim[team];
    const aiming = isActive && g.dragging && g.phase === "aim";
    const charge = aiming ? aim.power : isActive && g.remoteAiming ? aim.power * 0.7 : 0;
    const recoil = g.recoil[team];
    const aimAngle = isActive ? aim.angleDeg : 38;
    const ready = isActive && (g.phase === "aim" || g.remoteAiming);
    const towerFeet = cs.baseY - TOWER_H;
    const centerFeet = cs.battlement.y;
    const frontX = cs.frontTowerX + TOWER_W / 2;
    const backX = cs.backTowerX + TOWER_W / 2;
    const mageX = cs.centerX + CENTER_W / 2 - face * 26;

    if (stage !== "rubble") {
      const loaded = ready && recoil <= 0;
      const highlight = isActive && (g.phase === "aim" || g.remoteAiming || g.phase === "flight");
      // Every weapon launches from the front Ranger perch, so that is the one perch that lights up.
      if (highlight) perchAura(c, frontX, towerFeet, g, 46);
      // Back tower: Knight + Catapult
      const catX = stationOf(cs, "catapult_boulder").x;
      drawCatapult(c, catX - face * 4, towerFeet, face, weapon === "catapult_boulder" ? aimAngle : 40, weapon === "catapult_boulder" && (loaded || aiming), weapon === "catapult_boulder" ? (aiming ? aim.power : ready ? Math.max(0.2, aim.power) : aim.power) : 0, weapon === "catapult_boulder" ? recoil : 0);
      drawKnightCrank(c, backX - face * 16, towerFeet, team, g.time, face, weapon === "catapult_boulder" ? charge : 0, weapon === "catapult_boulder" ? recoil : 0);
      // Front tower: Ranger + Ballista
      const balX = stationOf(cs, "ballista_arrow").x;
      drawBallista(c, balX - face * 4, towerFeet, face, weapon === "ballista_arrow" ? aimAngle : 30, weapon === "ballista_arrow" && (loaded || aiming), weapon === "ballista_arrow" ? (aiming ? aim.power : ready ? 0.15 : 0) : 0, weapon === "ballista_arrow" ? recoil : 0);
      drawRanger(c, frontX - face * 16, towerFeet, team, g.time, face);
      // Center keep: Mage
      const mageSel = weapon === "arcane_fireball";
      c.save();
      if (mageSel && recoil > 0) c.translate(face * recoil * 4, 0);
      drawMageCasting(c, mageX, centerFeet, team, g.time, face, mageSel ? charge : 0, mageSel ? recoil : 0, mageSel && ready);
      c.restore();
      if (weapon === "dragon_strike") {
        const flying = g.phase === "flight" && g.flightShooter === team && g.flightWeapon === "dragon_strike";
        drawSummonedDragon(c, g, team, flying ? Math.max(recoil, 0.6) : recoil, aiming || flying || (isActive && g.remoteAiming));
      }
    }
    // active turn marker above the active perch
    if (isActive && (g.phase === "aim" || g.remoteAiming)) {
      const px = weapon === "ballista_arrow" ? frontX : weapon === "catapult_boulder" ? backX : cs.centerX + CENTER_W / 2;
      const headTop = weapon === "ballista_arrow" ? towerFeet - 36 : weapon === "catapult_boulder" ? towerFeet - 36 : weapon === "dragon_strike" ? stationOf(cs, "dragon_strike").y - 34 : centerFeet - 40;
      const py = Math.max(62, headTop - 18) + Math.sin(g.time * 4) * 3;
      c.beginPath();
      c.moveTo(px - 9, py - 12);
      c.lineTo(px + 9, py - 12);
      c.lineTo(px, py);
      c.closePath();
      outlined(c, TEAM_COLOR[team], 2);
    }
  };

  // Mage variant with charge / thrust animation
  const drawMageCasting = (c: Ctx, x: number, y: number, team: TeamId, t: number, face: 1 | -1, charge: number, recoil: number, ready: boolean): void => {
    c.save();
    c.translate(x, y);
    c.scale(face, 1);
    const bob = Math.sin(t * 2.2) * 0.8;
    c.translate(0, bob);
    c.beginPath();
    c.moveTo(-9, 0);
    c.lineTo(-6, -20);
    c.quadraticCurveTo(0, -24, 6, -20);
    c.lineTo(9, 0);
    c.closePath();
    outlined(c, TEAM_COLOR[team]);
    c.fillStyle = "#F2C14E";
    c.fillRect(-6.5, -12, 13, 2.5);
    c.beginPath();
    c.arc(0, -26, 6, 0, Math.PI * 2);
    outlined(c, "#F6D3B0", 2);
    c.beginPath();
    c.moveTo(-4.5, -25);
    c.quadraticCurveTo(0, -14, 4.5, -25);
    c.closePath();
    outlined(c, "#EFEAE2", 1.6);
    c.fillStyle = OUTLINE;
    c.beginPath();
    c.arc(2.4, -27, 0.9, 0, Math.PI * 2);
    c.fill();
    c.beginPath();
    c.moveTo(-9, -29);
    c.lineTo(8, -29);
    c.lineTo(2, -44);
    c.quadraticCurveTo(6, -46, 8, -43);
    c.closePath();
    outlined(c, TEAM_DARK[team]);
    c.fillStyle = "#F2C14E";
    c.fillRect(-8, -31.5, 16, 2.5);
    // staff: raises as charge grows, thrusts forward on release
    const raise = charge * 10;
    const thrust = recoil * 8;
    const sx0 = 9 + thrust * 0.4;
    const sy0 = -2;
    const sx1 = 12 + thrust;
    const sy1 = -32 - raise;
    c.strokeStyle = OUTLINE;
    c.lineWidth = 2.6;
    c.beginPath();
    c.moveTo(sx0, sy0);
    c.lineTo(sx1, sy1);
    c.stroke();
    c.strokeStyle = "#8A5A33";
    c.lineWidth = 1.4;
    c.stroke();
    const ox = sx1 + 0.4;
    const oy = sy1 - 3;
    const base = ready ? 3.6 : 3.2;
    const glow = base + charge * 8 + Math.sin(t * (charge > 0 ? 14 : 3)) * (charge > 0 ? 1.2 : 0.4) + recoil * 4;
    const g = c.createRadialGradient(ox, oy, 0.5, ox, oy, glow * 2.2);
    g.addColorStop(0, "rgba(255,240,170,0.95)");
    g.addColorStop(0.45, "rgba(255,150,50,0.55)");
    g.addColorStop(1, "rgba(255,120,30,0)");
    c.fillStyle = g;
    c.beginPath();
    c.arc(ox, oy, glow * 2.2, 0, Math.PI * 2);
    c.fill();
    c.beginPath();
    c.arc(ox, oy, glow * 0.7, 0, Math.PI * 2);
    outlined(c, "#FFD35A", 1.4);
    if (charge > 0.05) {
      for (let i = 0; i < 4; i++) {
        const a = t * 6 + (i / 4) * Math.PI * 2;
        const rad = glow * 1.5;
        c.fillStyle = i % 2 ? "#FFF3B0" : "#FF9A3B";
        c.beginPath();
        c.arc(ox + Math.cos(a) * rad, oy + Math.sin(a) * rad * 0.8, 1.5, 0, Math.PI * 2);
        c.fill();
      }
    }
    c.restore();
  };

  const drawKnightCrank = (c: Ctx, x: number, y: number, team: TeamId, t: number, face: 1 | -1, crank: number, recoil: number): void => {
    c.save();
    c.translate(x, y);
    c.scale(face, 1);
    c.rotate(crank * 0.12 - recoil * 0.1);
    c.translate(0, Math.sin(t * 1.8 + 1) * 0.6);
    c.fillStyle = "#6E7A86";
    c.fillRect(-5, -7, 4, 7);
    c.fillRect(1.5, -7, 4, 7);
    c.beginPath();
    c.moveTo(-7, -6);
    c.lineTo(-6, -20);
    c.lineTo(6, -20);
    c.lineTo(7, -6);
    c.closePath();
    outlined(c, "#B9C4CC");
    c.fillStyle = TEAM_COLOR[team];
    c.fillRect(-3, -19, 6, 12);
    c.beginPath();
    c.arc(0, -25, 6, Math.PI, 0);
    c.lineTo(6, -21);
    c.lineTo(-6, -21);
    c.closePath();
    outlined(c, "#C9D3DA");
    c.fillStyle = OUTLINE;
    c.fillRect(-4.5, -25.5, 9, 1.8);
    c.beginPath();
    c.moveTo(-1, -30.5);
    c.quadraticCurveTo(-6, -38, -11, -34 + Math.sin(t * 4) * 1.2);
    c.quadraticCurveTo(-6, -33, -1, -30.5);
    c.closePath();
    outlined(c, TEAM_COLOR[team], 1.6);
    // shield on back arm
    c.beginPath();
    c.moveTo(-15, -19);
    c.lineTo(-7, -19);
    c.lineTo(-7, -11);
    c.quadraticCurveTo(-11, -5, -15, -11);
    c.closePath();
    outlined(c, TEAM_COLOR[team], 1.8);
    // crank handle in front hand, turning as the arm is pulled down
    if (crank > 0 || recoil > 0) {
      c.strokeStyle = OUTLINE;
      c.lineWidth = 2;
      const ha = -crank * 5 + recoil * 6;
      c.beginPath();
      c.moveTo(6, -14);
      c.lineTo(12 + Math.cos(ha) * 6, -14 + Math.sin(ha) * 6);
      c.stroke();
    }
    c.restore();
  };

  const drawTrajectoryPreview = (c: Ctx, g: Game): void => {
    if (!(g.phase === "aim" && g.dragging) || !g.myTeam || g.myTeam !== g.active || g.aimCancel || !aimReady()) return;
    const team = g.active;
    const aim = g.aim[team];
    if (aim.power < 0.04) return;
    const u = WORLD_HEIGHT / sizeRef.current.h; // world units per screen px
    const weapon = g.weapons[team];
    // Short opening launch arc: the exact simulateShot integrator (perch, speed, gravity, Blood Moon, storm drag, wind),
    // fading out long before the river, drawn exactly on the true Newtonian path from the Ranger launch point.
    const dots = aimPreviewDots({ ...g.shotBase, team, weapon, angleDeg: aim.angleDeg, power: aim.power, wind: g.wind, windY: g.windY }, 20 * u);
    const warm = 0.35 + 0.65 * aim.power;
    const hitPreviewBubbles = new Set<number>();
    let prevPt = muzzleOf(team, weapon);
    c.save();
    for (const d of dots) {
      const x = d.x;
      const y = d.y;
      if (g.weather === "lightning" && g.lightningBubbles.length > 0) {
        const dx = x - prevPt.x;
        const dy = y - prevPt.y;
        const len2 = dx * dx + dy * dy;
        for (let bi = 0; bi < g.lightningBubbles.length; bi++) {
          if (hitPreviewBubbles.has(bi)) continue;
          const b = g.lightningBubbles[bi]!;
          const tSeg = len2 > 0 ? Math.max(0, Math.min(1, ((b.x - prevPt.x) * dx + (b.y - prevPt.y) * dy) / len2)) : 0;
          const cx = prevPt.x + dx * tSeg;
          const cy = prevPt.y + dy * tSeg;
          if (Math.hypot(b.x - cx, b.y - cy) <= b.radius + 4) hitPreviewBubbles.add(bi);
        }
      }
      prevPt = { x, y };
      const dotLightning = Math.max((d as { readonly lightningLevel?: number }).lightningLevel ?? 0, hitPreviewBubbles.size);
      const r = d.r * u * (dotLightning > 0 ? 1.22 : 1);
      // crisp halo for contrast on dark/bright sky, then the dot
      c.globalAlpha = d.alpha * (dotLightning > 0 ? 0.72 : 0.55);
      c.fillStyle = dotLightning >= 2 ? "rgba(255,220,90,0.85)" : dotLightning === 1 ? "rgba(70,210,255,0.85)" : "rgba(10,14,28,0.85)";
      c.beginPath();
      c.arc(x, y, r + (dotLightning > 0 ? 2.6 : 1.4) * u, 0, Math.PI * 2);
      c.fill();
      c.globalAlpha = d.alpha;
      c.fillStyle =
        dotLightning >= 2
          ? "#FFF29C"
          : dotLightning === 1
            ? "#8AF6FF"
            : "rgb(255," + Math.round(255 - 40 * warm * (1 - d.t)) + "," + Math.round(255 - 120 * warm * (1 - d.t)) + ")";
      c.beginPath();
      c.arc(x, y, r, 0, Math.PI * 2);
      c.fill();
    }
    c.globalAlpha = 1;
    // Minimal angle / power pill just above the perch (constant on-screen size, clear of the thumb).
    const pw = 84 * u;
    const ph = 24 * u;
    // Anchored above the ✕ hub at the grab point (never under the thumb, never over the badge).
    const anchor = g.dragOrigin ?? muzzleOf(team, weapon);
    const tx = anchor.x;
    const ty = anchor.y - (AIM_CANCEL_RADIUS_PX + 26) * u;
    c.fillStyle = "rgba(14,18,32,0.72)";
    rr(c, tx - pw / 2, ty - ph / 2, pw, ph, ph / 2);
    c.fill();
    c.lineWidth = 1 * u;
    c.strokeStyle = "rgba(255,255,255,0.16)";
    c.stroke();
    c.font = "600 " + 12.5 * u + "px -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif";
    c.textAlign = "center";
    c.textBaseline = "middle";
    c.fillStyle = "#FFFFFF";
    c.fillText(Math.round(aim.angleDeg) + "°  " + Math.round(aim.power * 100) + "%", tx, ty + 0.5 * u);
    c.restore();
  };

  /** The shot has been slingshot out of the tornado (supercharged: speed boost + TORNADO_DAMAGE_MULTIPLIER× damage). */
  const supercharged = (g: Game): boolean => g.flight !== null && g.flight.ejectIdx >= 0 && Math.floor(g.flightT) >= g.flight.ejectIdx;
  /** Vivid layered arcane aura (cheap alpha circles + a spinning spark ring, no shadowBlur) around a supercharged shot. */
  const drawSuperchargeAura = (c: Ctx, g: Game, x: number, y: number): void => {
    const t = g.time;
    const pulse = 0.85 + 0.15 * Math.sin(t * 22);
    c.save();
    c.globalCompositeOperation = "lighter";
    const layers: readonly [number, string][] = [
      [34, "rgba(90,200,255,0.10)"],
      [25, "rgba(150,120,255,0.14)"],
      [18, "rgba(110,240,255,0.22)"],
      [12, "rgba(255,226,140,0.30)"],
      [7, "rgba(255,255,235,0.45)"],
    ];
    for (const [r, col] of layers) {
      c.fillStyle = col;
      c.beginPath();
      c.arc(x, y, r * pulse, 0, Math.PI * 2);
      c.fill();
    }
    c.strokeStyle = "rgba(255,232,150,0.75)";
    c.lineWidth = 1.6;
    for (let k = 0; k < 6; k++) {
      const a = t * 9 + (k * Math.PI) / 3;
      const r0 = 13 + 3 * Math.sin(t * 17 + k);
      c.beginPath();
      c.moveTo(x + Math.cos(a) * r0, y + Math.sin(a) * r0);
      c.lineTo(x + Math.cos(a + 0.35) * (r0 + 7), y + Math.sin(a + 0.35) * (r0 + 7));
      c.stroke();
    }
    c.restore();
  };

  /** Electric crackling aura + jagged lightning arcs wrapping along/around a lightning-charged projectile. */
  const drawLightningAura = (c: Ctx, g: Game, x: number, y: number, vx: number, vy: number, level: number): void => {
    const t = g.time;
    const pulse = 0.88 + 0.12 * Math.sin(t * 28);
    const high = level >= 2;
    const ang = Math.atan2(vy, vx);
    const tick = Math.floor(t * 20);
    c.save();
    c.globalCompositeOperation = "lighter";
    c.lineCap = "round";
    c.lineJoin = "round";

    // Layered electric plasma glow (cheap circles, no shadowBlur).
    const scale = high ? 1.28 : 1;
    const layers: readonly [number, string][] = [
      [34 * scale, "rgba(75, 200, 255, 0.14)"],
      [24 * scale, high ? "rgba(255, 232, 120, 0.18)" : "rgba(110, 240, 255, 0.20)"],
      [16 * scale, "rgba(130, 248, 255, 0.28)"],
      [10 * scale, high ? "rgba(255, 248, 190, 0.42)" : "rgba(235, 252, 255, 0.42)"],
    ];
    for (const [r, col] of layers) {
      c.fillStyle = col;
      c.beginPath();
      c.arc(x, y, r * pulse, 0, Math.PI * 2);
      c.fill();
    }

    // Jagged crackling lightning arcs wrapping along and around the projectile heading.
    c.translate(x, y);
    c.rotate(ang);
    const arcCount = high ? 4 : 2;
    for (let k = 0; k < arcCount; k++) {
      const s0 = tick * 37 + k * 23;
      const side = k % 2 === 0 ? 1 : -1;
      const spread = (k < 2 ? 12 : 18) * scale;
      const len = (k < 2 ? 24 : 30) * scale;
      const pts: Point[] = [];
      const segs = 5;
      for (let s = 0; s <= segs; s++) {
        const u = s / segs;
        const px = -len * 0.65 + u * len * 1.2;
        const py = side * (Math.sin(u * Math.PI) * spread * 0.7 + (hash01(s0 + s * 5) - 0.5) * spread);
        pts.push({ x: px, y: py });
      }
      const isGold = high && k >= 2;
      c.strokeStyle = isGold ? "rgba(255, 230, 115, 0.85)" : "rgba(85, 225, 255, 0.88)";
      c.lineWidth = isGold ? 3.2 : 3.0;
      c.beginPath();
      pts.forEach((p, idx) => (idx === 0 ? c.moveTo(p.x, p.y) : c.lineTo(p.x, p.y)));
      c.stroke();
      c.strokeStyle = isGold ? "rgba(255, 254, 225, 0.98)" : "rgba(255, 255, 255, 0.98)";
      c.lineWidth = 1.25;
      c.stroke();
    }
    c.restore();
  };

  const drawTrail = (c: Ctx, g: Game): void => {
    if (g.trail.length < 2) return;
    const w = g.flightWeapon;
    const n = g.trail.length;
    c.save();
    c.lineCap = "round";
    c.lineJoin = "round";
    if (w === "catapult_boulder") {
      c.strokeStyle = "rgba(20,16,18,0.55)";
      c.lineWidth = 7;
      c.beginPath();
      g.trail.forEach((p, i) => (i === 0 ? c.moveTo(p.x, p.y) : c.lineTo(p.x, p.y)));
      c.stroke();
    }
    c.globalCompositeOperation = "lighter";
    // Supercharged by tornado or lightning bubbles: blazing electric cyan / white-gold trail.
    const charged = supercharged(g);
    const baseOuter = charged ? "110,240,255" : w === "arcane_fireball" ? "90,220,255" : w === "catapult_boulder" ? "255,120,40" : "255,214,110";
    const baseInner = charged ? "255,236,150" : w === "arcane_fireball" ? "240,170,255" : w === "catapult_boulder" ? "255,190,90" : "255,250,225";
    const tick = Math.floor(g.time * 20);
    for (let i = 1; i < n; i++) {
      const p0 = g.trail[i - 1];
      const p1 = g.trail[i];
      if (!p0 || !p1 || (p0.sw && p1.sw)) continue;
      const t = i / n;
      const ll = p1.ll ?? 0;
      const isLit = ll >= 1;
      const outer = isLit ? "85,225,255" : baseOuter;
      const inner = ll >= 2 ? "255,244,175" : isLit ? "255,255,255" : baseInner;
      const wk = isLit ? (ll >= 2 ? 2.1 : 1.8) : charged ? 1.8 : 1;
      c.strokeStyle = "rgba(" + outer + "," + (t * (isLit || charged ? 0.58 : 0.35)).toFixed(3) + ")";
      c.lineWidth = (2 + t * 10) * wk;
      c.beginPath(); c.moveTo(p0.x, p0.y); c.lineTo(p1.x, p1.y); c.stroke();
      c.strokeStyle = "rgba(" + inner + "," + (t * (isLit ? 0.94 : 0.85)).toFixed(3) + ")";
      c.lineWidth = (0.8 + t * (w === "ballista_arrow" ? 2.6 : 4.5)) * wk;
      c.beginPath(); c.moveTo(p0.x, p0.y); c.lineTo(p1.x, p1.y); c.stroke();
      // Crackling electric zigzag filament along recent electrified trail segments.
      if (isLit && t > 0.38 && i % 2 === 0) {
        const mx = (p0.x + p1.x) * 0.5 + (hash01(tick * 31 + i * 13) - 0.5) * (10 + ll * 4);
        const my = (p0.y + p1.y) * 0.5 + (hash01(tick * 31 + i * 17 + 3) - 0.5) * (10 + ll * 4);
        c.strokeStyle = ll >= 2 ? "rgba(255,244,165," + (t * 0.85).toFixed(3) + ")" : "rgba(130,245,255," + (t * 0.85).toFixed(3) + ")";
        c.lineWidth = 1.6;
        c.beginPath();
        c.moveTo(p0.x, p0.y);
        c.lineTo(mx, my);
        c.lineTo(p1.x, p1.y);
        c.stroke();
      }
    }
    c.restore();
  };

  const drawProjectile = (c: Ctx, g: Game, layer: "back" | "front" = "front"): void => {
    const cur = flightPos(g);
    if (!cur || !g.flight) return;
    const frames = g.flight.frames;
    const { x, y, a, ft } = cur;
    // Whirlwind depth: in front of the funnel = larger + bright, behind = smaller + dimmed (drawn under the funnel).
    const behind = a.depth !== undefined && a.depth < 0;
    if ((layer === "back") !== behind) return;
    const depthScale = a.depth === undefined ? 1 : 1 + 0.34 * a.depth;
    c.save();
    if (a.depth !== undefined) {
      c.globalAlpha = 0.5 + 0.5 * ((a.depth + 1) / 2);
      c.translate(x, y);
      c.scale(depthScale, depthScale);
      c.translate(-x, -y);
    }
    if (layer === "front" && supercharged(g)) drawSuperchargeAura(c, g, x, y);
    if (layer === "front" && (a.lightningLevel ?? 0) >= 1) drawLightningAura(c, g, x, y, a.vx, a.vy, a.lightningLevel ?? 1);
    drawProjectileBody(c, g, frames, a, x, y, ft);
    c.restore();
  };

  const drawProjectileBody = (c: Ctx, g: Game, frames: readonly FlightFrame[], a: FlightFrame, x: number, y: number, ft: number): void => {
    if (a.spin && a.depth === undefined) {
      c.save();
      c.translate(x, y);
      c.rotate(g.flightT * 0.9);
      c.strokeStyle = "rgba(150,245,235,0.7)";
      c.lineWidth = 2.5;
      for (let s = 0; s < 3; s++) {
        c.beginPath();
        c.arc(0, 0, 16 + s * 5, s * 2.1, s * 2.1 + 1.3);
        c.stroke();
      }
      c.restore();
    }
    c.save();
    c.globalCompositeOperation = "lighter";
    if (g.flightWeapon === "ballista_arrow") glowPool(c, x, y, 22, "rgba(255,236,170,0.55)", "rgba(255,200,80,0)");
    else if (g.flightWeapon === "catapult_boulder") glowPool(c, x, y, 30, "rgba(255,150,60,0.45)", "rgba(255,80,20,0)");
    else {
      if (g.flightWeapon === "dragon_strike") {
        glowPool(c, x, y, 60, "rgba(255,190,80,0.6)", "rgba(230,60,30,0)");
        glowPool(c, x, y, 28, "rgba(255,240,180,0.6)", "rgba(255,120,30,0)");
      } else {
        glowPool(c, x, y, 52, "rgba(80,220,255,0.5)", "rgba(200,60,255,0)");
        glowPool(c, x, y, 26, "rgba(255,120,255,0.45)", "rgba(120,60,255,0)");
      }
    }
    c.restore();
    if (g.flightWeapon === "ballista_arrow") drawArrow(c, x, y, a.vx, a.vy);
    else if (g.flightWeapon === "catapult_boulder") drawBoulder(c, x, y, boulderSpin(frames, ft));
    else if (g.flightWeapon === "dragon_strike") drawDragonFireball(c, x, y, a.vx, a.vy, g.time);
    else drawFireball(c, x, y, a.vx, a.vy, g.time);
  };

  const drawParticles = (c: Ctx, g: Game, layer: "back" | "front"): void => {
    for (const p of g.particles) {
      const isSmoke = p.kind === "smoke";
      if ((layer === "back") !== isSmoke) continue;
      const k = 1 - p.life / p.maxLife;
      const alpha = Math.max(0, Math.min(1, isSmoke ? k * 0.9 : k * 1.2));
      if (alpha <= 0.01) continue;
      // Cheap path (no save/restore) for the common round particles.
      if (p.kind !== "debris") {
        c.globalAlpha = alpha;
        const glow = p.kind === "ember" || p.kind === "spark";
        if (glow) c.globalCompositeOperation = "lighter";
        c.fillStyle = p.color;
        c.beginPath();
        c.arc(p.x, p.y, glow ? p.size * k * 1.3 : p.size, 0, Math.PI * 2);
        c.fill();
        if (glow) c.globalCompositeOperation = "source-over";
        c.globalAlpha = 1;
        continue;
      }
      c.save();
      c.globalAlpha = alpha;
      {
        c.translate(p.x, p.y);
        c.rotate(p.rot);
        c.fillStyle = p.color;
        c.strokeStyle = OUTLINE;
        c.lineWidth = 1.2;
        c.beginPath();
        c.rect(-p.size / 2, -p.size / 2, p.size, p.size * 0.8);
        c.fill();
        c.stroke();
      }
      c.restore();
    }
  };

  const drawHpBar = (c: Ctx, g: Game, team: TeamId): void => {
    const cs = g.world.castles[team];
    const w = 110;
    const x = cs.keep.x + KEEP_W / 2 - w / 2;
    // sit just below the castle base so it never clips into the top HUD on high plateaus
    const y = Math.min(WORLD_HEIGHT - 34, cs.baseY + 10);
    const pct = g.hp[team] / CASTLE_MAX_HP;
    c.fillStyle = "rgba(12,10,10,0.6)";
    rr(c, x - 3, y - 3, w + 6, 22, 8);
    c.fill();
    c.fillStyle = "rgba(255,255,255,0.18)";
    rr(c, x, y, w, 7, 3.5);
    c.fill();
    c.fillStyle = pct > 0.65 ? "#6CCB5F" : pct >= 0.3 ? "#F2B33D" : "#EE5A4A";
    if (pct > 0) {
      rr(c, x, y, Math.max(7, w * pct), 7, 3.5);
      c.fill();
    }
    c.fillStyle = "#FFFFFF";
    c.font = "700 10px -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif";
    c.textAlign = "center";
    c.textBaseline = "top";
    c.fillText(g.names[team] + "  " + g.hp[team], x + w / 2, y + 9);
  };

  const drawFloats = (c: Ctx, g: Game): void => {
    for (const f of g.floats) {
      if (f.age < 0) continue;
      const dur = f.dur ?? 1.8;
      const k = Math.min(1, f.age / dur);
      c.save();
      c.globalAlpha = k < 0.75 ? 1 : Math.max(0, 1 - (k - 0.75) / 0.25);
      const y = f.y - k * (f.huge ? 28 : 40);
      if (f.huge) {
        const pop = 1 + 0.16 * Math.exp(-f.age * 5);
        c.translate(f.x, y);
        c.scale(pop, pop);
        c.font = "900 36px -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif";
        c.textAlign = "center";
        c.textBaseline = "middle";
        c.shadowColor = "rgba(255, 110, 30, 0.9)";
        c.shadowBlur = 18;
        c.lineWidth = 8;
        c.strokeStyle = "rgba(92, 14, 10, 0.94)";
        c.strokeText(f.text, 0, 0);
        c.fillStyle = f.color;
        c.fillText(f.text, 0, 0);
      } else {
        c.font = "800 " + (f.big ? 26 : 20) + "px -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif";
        c.textAlign = "center";
        c.textBaseline = "middle";
        c.lineWidth = 5;
        c.strokeStyle = "rgba(40,28,22,0.85)";
        c.strokeText(f.text, f.x, y);
        c.fillStyle = f.color;
        c.fillText(f.text, f.x, y);
      }
      c.restore();
    }
  };

  // ── loop ──
  const resize = (): void => {
    const rect = wrap.getBoundingClientRect();
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = Math.max(280, rect.width);
    const h = Math.max(200, rect.height);
    sizeRef.current = { w, h, dpr };
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    canvas.style.width = w + "px";
    canvas.style.height = h + "px";
  };
  resize();
  const ro = new ResizeObserver(() => resize());
  ro.observe(wrap);
  g.cam = shooterCam(first.state.turn?.team ?? first.myTeam ?? g.active);

  let raf = 0;
  let last = performance.now();
  let lastDraw = -1e9;
  let destroyed = false;
  const frame = (now: number): void => {
    if (destroyed) return;
    // ~60fps pacing: skip redundant 120Hz frames on ProMotion displays.
    if (now - lastDraw < 1000 / 60 - 1.5) {
      raf = requestAnimationFrame(frame);
      return;
    }
    lastDraw = now;
    const dt = Math.min(0.05, (now - last) / 1000);
    last = now;
    sync(read(), Date.now());
    update(dt);
    if (ctx) render(ctx, g);
    raf = requestAnimationFrame(frame);
  };
  raf = requestAnimationFrame(frame);

  return {
    toWorld: screenToWorld,
    panBy: (dx: number): void => {
      const { h } = sizeRef.current;
      // Announcements & the Victory Dragon finale own the camera until they finish.
      if (g.showcase || (g.finale && !g.finale.notified)) return;
      g.userPanned = true;
      g.panV = 0;
      g.camTarget = clampCam((g.camTarget ?? g.cam) + dx / (h / WORLD_HEIGHT));
    },
    fling: (pointerVx: number): void => {
      // Dragging left moves the camera right.
      if (g.showcase || (g.finale && !g.finale.notified)) return;
      g.panV = -pointerVx;
    },
    stopMomentum: (): void => {
      g.panV = 0;
    },
    canAim: aimReady,
    aimZoneHit: (p: Point): boolean => {
      const team = g.myTeam;
      if (!team || !aimReady()) return false;
      // ONLY the single gold Ranger launch circle (+ a small touch margin, in screen px) starts aiming; see aim-zone.ts.
      const weapon = g.weapons[team];
      const { w, h } = sizeRef.current;
      const cam = { cam: g.cam, scale: h / WORLD_HEIGHT, viewWidthPx: w };
      return dragIntentAt(p, cam, true, muzzleOf(team, weapon)) === "aim";
    },
    resetCamera: (): void => {
      g.userPanned = false;
      g.panV = 0;
      if (g.phase === "over") {
        g.camTarget = shooterCam(g.myTeam ?? g.active);
        return;
      }
      const hidden = g.myTeam !== null && g.active !== g.myTeam && g.mistLeft[g.active] > 0;
      g.camTarget = shooterCam(hidden && g.myTeam ? g.myTeam : g.active);
    },
    hud: (): ArenaHudInfo => ({
      matchTime: g.matchTime,
      banner: g.banner,
      bannerVisible: g.bannerT > 0,
      announce: g.showcase ? { kind: g.showcase.kind, mode: g.showcase.mode, team: g.showcase.team, key: g.showcase.key, t: g.showcase.t, dur: g.showcase.dur } : null,
    }),
    destroy: (): void => {
      destroyed = true;
      cancelAnimationFrame(raf);
      ro.disconnect();
      gameAudio().stopAmbient();
    },
  };
}
