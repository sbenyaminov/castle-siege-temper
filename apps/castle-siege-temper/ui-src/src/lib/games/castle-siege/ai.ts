import type { Rng } from "./clock";
import { GAME_PACING } from "./pacing";
import { clampAngle, clampPower, simulateShot, type ShotInput } from "./physics";
import type { RoomState } from "./protocol";
import { WEAPONS, type WeaponId } from "./weapons";
import { buildWorld, hazardsOf, otherTeam, type TeamId } from "./world-map";

/**
 * Authoritative solo opponent. When a team has 0 human players at START_GAME it becomes RoomState.aiTeam, and on its
 * turns the GameRoom alarm fires a shot chosen here. Pure + deterministic: every random draw comes from the room's
 * persisted PRNG, and the aim is solved with the exact same simulateShot the server uses to resolve every shot.
 */

/** Pseudo shooter id used in TurnState / ShotRecord for AI turns (never a real Better Auth user id). */
export const AI_SHOOTER_ID = "castle-siege-ai";
/** Display name for the AI team when no custom team name is set. */
export const AI_NAME = "AI";
/** The AI "thinks" this long after its turn starts before it fires (also lets the previous impact settle). */
export const AI_THINK_MS = GAME_PACING.AI_FIRE_DELAY_MS;
/** Hard cap on physics simulations per AI decision (~0.15 ms each) so an alarm stays a few ms of CPU. */
export const AI_MAX_SIMS = 48;
/** Aim noise (standard deviation) in clear sight, and when the target castle is hidden in Arcane Mist. */
export const AI_SCATTER = { angleDeg: 4, power: 0.065 } as const;
export const AI_MIST_SCATTER = { angleDeg: 8, power: 0.13 } as const;

export type AiShot = { readonly weapon: WeaponId; readonly angleDeg: number; readonly power: number };

type AiView = Pick<RoomState, "map" | "castles" | "worldEvent" | "skyWeather" | "barricadeIntact" | "arcaneMist" | "skipTurns"> & {
  /** Dragon clock at the moment the AI fires (the patrolling River Dragon's position depends on it). */
  readonly dragonClockMs?: number;
};

/** Approximate normal draw (Irwin–Hall, 4 uniforms) scaled to the given standard deviation. */
function gaussian(rng: Rng, sd: number): number {
  const sum = rng.next() + rng.next() + rng.next() + rng.next();
  return (sum - 2) * Math.sqrt(3) * sd;
}

/** Weapon pick: Summon Dragon as a finisher (when the sky dragon is absent), Fireball in strong wind, else a mix. */
export function chooseAiWeapon(s: AiView, team: TeamId, wind: number, rng: Rng): WeaponId {
  const enemy = otherTeam(team);
  const enemyHp = s.castles[enemy].hp;
  const dragonOk = s.worldEvent.kind !== "dragon" && s.skipTurns[team] === 0;
  const roll = rng.next();
  if (dragonOk && enemyHp <= WEAPONS.dragon_strike.baseDamage && roll < 0.6) return "dragon_strike";
  if (dragonOk && roll < 0.08) return "dragon_strike";
  const strongWind = Math.abs(wind) >= 40;
  const r = rng.next();
  if (strongWind) return r < 0.55 ? "arcane_fireball" : r < 0.85 ? "catapult_boulder" : "ballista_arrow";
  return r < 0.45 ? "catapult_boulder" : r < 0.75 ? "arcane_fireball" : "ballista_arrow";
}

type Candidate = { readonly angleDeg: number; readonly power: number; readonly hit: boolean; readonly err: number };

/**
 * Solves an arc for one weapon: for a few launch angles, bisects power on the horizontal impact error toward the
 * enemy keep's core, preferring samples that actually hit the enemy castle. Returns the best candidate found.
 */
function solve(s: AiView, team: TeamId, weapon: WeaponId, wind: number, windY: number, angles: readonly number[], budget: { sims: number }): Candidate | null {
  const enemy = otherTeam(team);
  const world = buildWorld(s.map);
  const core = world.castles[enemy].core;
  const targetX = core.x + core.w / 2;
  const dir = world.castles[team].direction;
  const base: Omit<ShotInput, "angleDeg" | "power"> = {
    map: s.map,
    team,
    weapon,
    wind,
    windY,
    hazards: hazardsOf(s.worldEvent),
    skyWeather: s.skyWeather,
    barricades: s.barricadeIntact,
    dragonClockMs: s.dragonClockMs ?? 0,
  };
  const found: { best: Candidate | null } = { best: null };
  const consider = (c: Candidate): void => {
    const b = found.best;
    if (!b || (c.hit && !b.hit) || (c.hit === b.hit && Math.abs(c.err) < Math.abs(b.err))) found.best = c;
  };
  const sample = (angleDeg: number, power: number): Candidate => {
    budget.sims--;
    const r = simulateShot({ ...base, angleDeg, power });
    const c: Candidate = { angleDeg, power, hit: r.hitTeam === enemy, err: (r.impactX - targetX) * dir };
    consider(c);
    return c;
  };
  for (const angleDeg of angles) {
    if (budget.sims <= 0) break;
    const far = sample(angleDeg, 1);
    if (far.err < 0 && !far.hit) continue; // cannot reach at this angle
    let lo = 0;
    let hi = 1;
    for (let i = 0; i < 7 && budget.sims > 0; i++) {
      const mid = (lo + hi) / 2;
      const c = sample(angleDeg, mid);
      if (c.err < 0) lo = mid;
      else hi = mid;
    }
    if (found.best?.hit) return found.best;
  }
  return found.best;
}

/** Launch angles to try for a weapon, in a seeded order (flat arrows, lobbed boulders). */
function anglesFor(weapon: WeaponId, rng: Rng): number[] {
  const preferred: Record<WeaponId, number[]> = {
    ballista_arrow: [35, 45, 25, 55],
    catapult_boulder: [50, 60, 40, 68],
    arcane_fireball: [45, 55, 35, 62],
    dragon_strike: [40, 50, 30, 58],
  };
  const xs = [...preferred[weapon]];
  // Seeded jitter on the first choice so the AI doesn't always lob the same arc.
  xs[0] = xs[0]! + Math.round((rng.next() - 0.5) * 8);
  return xs;
}

/**
 * The AI's shot for this turn: weapon + solved arc + seeded human-like scatter (wider when the target castle is
 * hidden in Arcane Mist). Falls back to other weapons when hazards block every arc, and to the closest miss if no
 * weapon can hit within the simulation budget.
 */
export function chooseAiShot(s: AiView, team: TeamId, wind: number, rng: Rng, windY = 0): AiShot {
  const enemy = otherTeam(team);
  const first = chooseAiWeapon(s, team, wind, rng);
  const order: WeaponId[] = [first, ...(["catapult_boulder", "arcane_fireball", "ballista_arrow"] as const).filter((w) => w !== first)];
  const budget = { sims: AI_MAX_SIMS };
  let pick: { weapon: WeaponId; c: Candidate } | null = null;
  for (const weapon of order) {
    if (budget.sims <= 0) break;
    if (weapon === "dragon_strike" && s.worldEvent.kind === "dragon") continue;
    const c = solve(s, team, weapon, wind, windY, anglesFor(weapon, rng), budget);
    if (c && (!pick || (c.hit && !pick.c.hit) || (c.hit === pick.c.hit && Math.abs(c.err) < Math.abs(pick.c.err)))) pick = { weapon, c };
    if (pick?.c.hit) break;
  }
  const weapon = pick?.weapon ?? "catapult_boulder";
  const aim = pick?.c ?? { angleDeg: 50, power: 0.7 };
  const scatter = s.arcaneMist[enemy].activeTurnsLeft > 0 ? AI_MIST_SCATTER : AI_SCATTER;
  return {
    weapon,
    angleDeg: Math.round(clampAngle(aim.angleDeg + gaussian(rng, scatter.angleDeg)) * 10) / 10,
    power: Math.round(clampPower(aim.power + gaussian(rng, scatter.power)) * 1000) / 1000,
  };
}
