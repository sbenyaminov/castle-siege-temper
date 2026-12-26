import { LIGHTNING_DAMAGE_MULTIPLIER, PART_MULTIPLIER, type CastlePart } from "./world-map";

export { LIGHTNING_DAMAGE_MULTIPLIER };

/**
 * The four siege weapons (the 4th, Summon Dragon, is a high-risk finisher that costs the firing team its next turn). Every number here is authoritative: the server simulates with it and the client only
 * uses it to preview/animate. Tuning a weapon is a one-line change that both sides pick up.
 */

export const WEAPON_IDS = ["ballista_arrow", "catapult_boulder", "arcane_fireball", "dragon_strike"] as const;
export type WeaponId = (typeof WEAPON_IDS)[number];

/**
 * Wind is a force, so its acceleration falls with mass: a = F/m. Normalized so a 4 kg Ballista Arrow feels the full
 * wind (1.0), a 10 kg Fireball ~0.63, a 24 kg Dragon bolt ~0.41 and a 90 kg Catapult Boulder only ~0.21.
 */
export const WIND_REF_MASS = 4;
export function windAccelFactor(mass: number): number {
  return Math.round(Math.sqrt(WIND_REF_MASS / Math.max(WIND_REF_MASS, mass)) * 1000) / 1000;
}

export type WeaponDef = {
  readonly id: WeaponId;
  readonly label: string;
  /** Launch speed in px/s at power 0 and power 1 (linear in between). */
  readonly minSpeed: number;
  readonly maxSpeed: number;
  /** Multiplies world gravity (constant downward acceleration): < 1 flattens the arc, > 1 drops it steeply. */
  readonly gravityScale: number;
  /** How strongly wind pushes the projectile: windAccelFactor(mass), so heavy shots resist wind. */
  readonly windFactor: number;
  /** Projectile mass (kg): drives wind resistance, plus UI and SFX weight. */
  readonly mass: number;
  /** Damage on a keep hit. */
  readonly baseDamage: number;
  /** Extra fire damage applied on any castle hit (Arcane Fireball and Dragon Strike). */
  readonly burnDamage: number;
  /** Forgiving hit radius around castle hitboxes (px). */
  readonly splashRadius: number;
  /** Collision radius of the projectile itself (px). */
  readonly radius: number;
};

export const WEAPONS: Readonly<Record<WeaponId, WeaponDef>> = {
  ballista_arrow: {
    id: "ballista_arrow",
    label: "Ballista Arrow",
    minSpeed: 560,
    maxSpeed: 1560,
    gravityScale: 0.55,
    windFactor: windAccelFactor(4),
    mass: 4,
    baseDamage: 26,
    burnDamage: 0,
    splashRadius: 0,
    radius: 3,
  },
  catapult_boulder: {
    id: "catapult_boulder",
    label: "Catapult Spiked Boulder",
    minSpeed: 500,
    maxSpeed: 1500,
    gravityScale: 1.1,
    windFactor: windAccelFactor(90),
    mass: 90,
    baseDamage: 44,
    burnDamage: 0,
    splashRadius: 0,
    radius: 12,
  },
  arcane_fireball: {
    id: "arcane_fireball",
    label: "Arcane Fireball",
    minSpeed: 520,
    maxSpeed: 1320,
    gravityScale: 0.8,
    windFactor: windAccelFactor(10),
    mass: 10,
    baseDamage: 32,
    burnDamage: 0,
    splashRadius: 24,
    radius: 8,
  },
  dragon_strike: {
    id: "dragon_strike",
    label: "Summon Dragon",
    minSpeed: 700,
    maxSpeed: 1600,
    gravityScale: 0.9,
    windFactor: windAccelFactor(24),
    mass: 24,
    baseDamage: 80,
    burnDamage: 0,
    splashRadius: 10,
    radius: 7,
  },
};

export function isWeaponId(v: unknown): v is WeaponId {
  return typeof v === "string" && (WEAPON_IDS as readonly string[]).includes(v);
}

export function launchSpeed(weapon: WeaponDef, power: number): number {
  const p = Math.min(Math.max(power, 0), 1);
  return weapon.minSpeed + (weapon.maxSpeed - weapon.minSpeed) * p;
}

export type DamageBreakdown = { readonly direct: number; readonly burn: number; readonly total: number; readonly critical: boolean };

/** Symmetric proc: every weapon has the same 15% chance on a castle hit to deal 1.25× (stacked with the zone). */
export const CRIT_CHANCE = 0.15;
export const CRIT_MULTIPLIER = 1.25;
/** A shot slingshot out of the river tornado is supercharged: 2× damage on a castle hit (stacks with zone + proc). */
export const TORNADO_DAMAGE_MULTIPLIER = 2;
/** "burn" is the Fireball's proc, "crit" the proc of the other three weapons. */
export type DamageProc = "none" | "crit" | "burn";

export function procFor(weaponId: WeaponId, rolled: boolean): DamageProc {
  if (!rolled) return "none";
  return weaponId === "arcane_fireball" ? "burn" : "crit";
}

/** Moonshot airtime bonus: +0.25×/s above 1.5s free-flight, ONLY active once >= 1.50× (3.5s+ air time), capped at 2.5×. Below 1.50× counts as a regular 1.0× hit. */
export const MOONSHOT_THRESHOLD_SEC = 1.5;
export const MOONSHOT_RATE_PER_SEC = 0.25;
export const MOONSHOT_MIN_MULT = 1.5;
export const MOONSHOT_MAX_MULT = 2.5;

export function moonshotMultiplier(airSec: number): number {
  if (airSec <= MOONSHOT_THRESHOLD_SEC) return 1;
  const raw = Math.min(MOONSHOT_MAX_MULT, 1 + (airSec - MOONSHOT_THRESHOLD_SEC) * MOONSHOT_RATE_PER_SEC);
  return raw >= MOONSHOT_MIN_MULT ? raw : 1;
}

export type DamageOptions = {
  readonly proc?: DamageProc | boolean;
  readonly tornado?: boolean;
  readonly lightningHits?: number;
  readonly airSec?: number;
};

/**
 * Zone damage: base × (proc ? 1.25 : 1) × (tornado ? 2 : 1) × 2^lightningHits × moonshotMultiplier(airSec) ×
 * PART_MULTIPLIER[part] (tower = 0.60× glancing, roof = 1.0× standard, core = 2.0× / INSTANT KO), rounded.
 * `critical` = core zone hit.
 */
export function damageFor(weaponId: WeaponId, part: CastlePart, opts?: DamageOptions): DamageBreakdown;
export function damageFor(
  weaponId: WeaponId,
  part: CastlePart,
  proc?: boolean,
  tornado?: boolean,
  lightningHits?: number,
  airSec?: number,
): DamageBreakdown;
export function damageFor(
  weaponId: WeaponId,
  part: CastlePart,
  procOrOpts: boolean | DamageOptions = false,
  tornadoArg = false,
  lightningHitsArg = 0,
  airSecArg = 0,
): DamageBreakdown {
  const w = WEAPONS[weaponId];
  let hasProc = false;
  let tornado = false;
  let lightningHits = 0;
  let airSec = 0;
  if (typeof procOrOpts === "object" && procOrOpts !== null) {
    hasProc = typeof procOrOpts.proc === "boolean" ? procOrOpts.proc : procOrOpts.proc !== undefined && procOrOpts.proc !== "none";
    tornado = procOrOpts.tornado ?? false;
    lightningHits = procOrOpts.lightningHits ?? 0;
    airSec = procOrOpts.airSec ?? 0;
  } else {
    hasProc = procOrOpts;
    tornado = tornadoArg;
    lightningHits = lightningHitsArg;
    airSec = airSecArg;
  }
  const lightningMult = Math.pow(LIGHTNING_DAMAGE_MULTIPLIER, Math.max(0, Math.min(6, lightningHits)));
  const moonshotMult = moonshotMultiplier(airSec);
  const direct = Math.round(
    w.baseDamage *
      (hasProc ? CRIT_MULTIPLIER : 1) *
      (tornado ? TORNADO_DAMAGE_MULTIPLIER : 1) *
      lightningMult *
      moonshotMult *
      PART_MULTIPLIER[part],
  );
  return { direct, burn: 0, total: direct, critical: part === "core" };
}

/**
 * Heavy Storm extra air drag (1/s): light Ballista Arrows are weighed down hard, heavy Catapult Boulders punch through.
 */
export const STORM_DRAG: Readonly<Record<WeaponId, number>> = {
  ballista_arrow: 0.5,
  arcane_fireball: 0.22,
  dragon_strike: 0.18,
  catapult_boulder: 0.05,
};
