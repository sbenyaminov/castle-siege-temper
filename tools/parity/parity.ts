/**
 * Differential parity: the ORIGINAL TypeScript engine (read-only from /workspace/playground) vs the Rust module source
 * (apps/castle-siege-temper/modules/castle_engine.rs) compiled to WASM by the pinned rustc (tools/parity/build.sh).
 *
 *   Part 1  shot parity:        N seeded shots (all weapons, angles, power, wind, every global effect, barricades,
 *                               dragon clock) through physics.ts simulateShot vs Rust simulate_shot. Exact equality.
 *   Part 2  transition parity:  full matches driven through reducer.ts (the old Durable Object's brain) on a SimClock.
 *                               Before every engine-relevant transition (START_GAME, a human SHOOT, an AI shot, a turn
 *                               timeout) the TS pre-state becomes the Temper Input, the Rust engine answers, and EVERY
 *                               answer field is compared with the TS post-state (RNG state, HP, barricades, weather,
 *                               cooldowns, Arcane Mist, next shooter, cursors, skips, winner, the shot record, and the
 *                               timing of the next turn = Temper's beat statuses).
 * Run: cd /workspace/playground && node_modules/.bin/tsx /workspace/castle-siege-temper/tools/parity/parity.ts [shots] [matches]
 */
import { readFileSync, writeFileSync } from "node:fs";
import { simulateShot } from "../../../playground/src/lib/games/castle-siege/physics";
import { Rng } from "../../../playground/src/lib/games/castle-siege/clock";
import { mapFromSeed, makeVortex, makeDragonBlocker, effectTransitions, type TurnHazards, type SkyWeather } from "../../../playground/src/lib/games/castle-siege/world-map";
import { showcaseRunMs } from "../../../playground/src/lib/games/castle-siege/pacing";
import { createRoom, reduce, nextAlarmAt, type RoomInput } from "../../../playground/src/lib/games/castle-siege/reducer";
import type { RoomState } from "../../../playground/src/lib/games/castle-siege/protocol";
import type { WeaponId } from "../../../playground/src/lib/games/castle-siege/weapons";

const wasm = new WebAssembly.Instance(new WebAssembly.Module(readFileSync(new URL("./out/harness.wasm", import.meta.url))), {});
type Ex = { memory: WebAssembly.Memory; alloc_bytes(n: number): number; run(p: number, n: number): void; out_len(): number; out_ptr(): number };
const ex = wasm.exports as unknown as Ex;
const enc = new TextEncoder();
const dec = new TextDecoder();
function rust(line: string): string {
  const b = enc.encode(line);
  const p = ex.alloc_bytes(b.length);
  new Uint8Array(ex.memory.buffer, p, b.length).set(b);
  ex.run(p, b.length);
  return dec.decode(new Uint8Array(ex.memory.buffer, ex.out_ptr(), ex.out_len()));
}
const kv = (s: string): Record<string, string> => Object.fromEntries(s.split(" ").map((t) => { const i = t.indexOf("="); return [t.slice(0, i), t.slice(i + 1)]; }));

const WEAPONS: WeaponId[] = ["ballista_arrow", "catapult_boulder", "arcane_fireball", "dragon_strike"];
const MISS = [null, "ground", "river", "spikes", "offmap", "timeout", "dragon_block", "barricade"];
const PART = [null, "tower", "roof", "core"];
const SKY: SkyWeather[] = [{ kind: "clear" }, { kind: "blood_moon", turnsLeft: 2 }, { kind: "dark_moon", turnsLeft: 2 }, { kind: "heavy_storm", turnsLeft: 2 }];
const nShots = Number(process.argv[2] ?? 20000);
const nMatches = Number(process.argv[3] ?? 300);
const t0 = performance.now();

// ── Part 1: shots ──
const rnd = new Rng(20261224);
const counts = { shots: 0, equal: 0, hits: 0, captured: 0, dragonBlocks: 0, barricades: 0, byEffect: [0, 0, 0, 0, 0, 0], byWeapon: [0, 0, 0, 0] };
const mismatches: string[] = [];
for (let n = 0; n < nShots; n++) {
  const mapSeed = rnd.int(0, 0xffffffff) >>> 0;
  const team = rnd.int(0, 1);
  const weapon = rnd.int(0, 3);
  const angleMilli = rnd.int(-20000, 85000);
  const powerMilli = rnd.int(200, 1000);
  const windOn = rnd.next() < 0.8;
  const wind = windOn ? rnd.int(-60000, 60000) / 1000 : 0;
  const windY = windOn ? rnd.int(-60000, 60000) / 1000 : 0;
  const effect = rnd.int(0, 5);
  const effectSeed = rnd.int(0, 0xffffffff) >>> 0;
  const clock = rnd.int(0, 600000);
  const barA = rnd.next() < 0.7, barB = rnd.next() < 0.7;
  const hazards: TurnHazards = effect === 1 ? { vortex: makeVortex(new Rng(effectSeed)), dragon: null } : effect === 2 ? { vortex: null, dragon: makeDragonBlocker(new Rng(effectSeed)) } : { vortex: null, dragon: null };
  const sky = effect >= 3 ? SKY[effect - 2]! : SKY[0]!;
  const r = simulateShot({ map: mapFromSeed(mapSeed), team: team === 0 ? "A" : "B", weapon: WEAPONS[weapon]!, angleDeg: angleMilli / 1000, power: powerMilli / 1000, wind, windY, hazards, skyWeather: sky, dragonClockMs: clock, barricades: { A: barA, B: barB } });
  const out = rust(["shot", team, weapon, angleMilli / 1000, powerMilli / 1000, wind, windY, effect, effectSeed, clock, barA ? 1 : 0, barB ? 1 : 0, mapSeed].join(" ")).split(" ");
  const ts = [r.hitTeam === "A" ? 0 : r.hitTeam === "B" ? 1 : 2, PART.indexOf(r.hitPart), r.outcome.kind === "miss" ? MISS.indexOf(r.outcome.miss) : 0,
    r.outcome.kind === "miss" && r.outcome.barricadeTeam ? (r.outcome.barricadeTeam === "A" ? 0 : 1) : 2, r.impactX, r.impactY, r.durationMs, r.vortexCaptured ? 1 : 0];
  const same = ts.every((v, i) => Number(out[i]) === v);
  counts.shots++; counts.byEffect[effect]!++; counts.byWeapon[weapon]!++;
  if (r.hitTeam) counts.hits++;
  if (r.vortexCaptured) counts.captured++;
  if (r.outcome.kind === "miss" && r.outcome.miss === "dragon_block") counts.dragonBlocks++;
  if (r.outcome.kind === "miss" && r.outcome.miss === "barricade") counts.barricades++;
  if (same) counts.equal++; else if (mismatches.length < 10) mismatches.push("shot " + JSON.stringify({ mapSeed, team, weapon, angleMilli, powerMilli, wind, windY, effect, effectSeed, clock, ts, rust: out }));
}
const t1 = performance.now();

// ── Part 2: transitions ──
const T = { transitions: 0, equal: 0, starts: 0, humanShots: 0, aiShots: 0, timeouts: 0, matchesFinished: 0, fieldsCompared: 0, hazardsRebuilt: 0 };
const effCode = (s: RoomState): number => s.worldEvent.kind === "tornado" ? 1 : s.worldEvent.kind === "dragon" ? 2 : s.skyWeather.kind === "blood_moon" ? 3 : s.skyWeather.kind === "dark_moon" ? 4 : s.skyWeather.kind === "heavy_storm" ? 5 : 0;
const effTurns = (s: RoomState): number => s.worldEvent.kind !== "none" ? s.worldEvent.turnsLeft : s.skyWeather.kind !== "clear" ? s.skyWeather.turnsLeft : 0;
const kindCode = (k: string | null): number => ({ tornado: 1, dragon: 2, blood_moon: 3, dark_moon: 4, heavy_storm: 5 } as Record<string, number>)[k ?? ""] ?? 0;
const tcode = (t: string | null | undefined): number => t === "A" ? 0 : t === "B" ? 1 : 2;

function inputOf(s: RoomState, kind: string, now: number, seed: number, extra = ""): string {
  const ps = s.players.map((p, i) => "p=" + p.userId + ":" + tcode(p.team) + ":" + (p.connected ? 1 : 0) + ":" + i).join(" ");
  const t = s.turn;
  const m = s.arcaneMist;
  return ["call", "kind=" + kind, "now=" + now, "rng=" + s.rngState, "map_seed=" + s.map.seed, "started_at=" + (s.startedAt ?? 0), ps,
    "ai=" + tcode(s.aiTeam), "effects_on=" + (s.matchConfig.effectsEnabled ? 1 : 0), "wind_on=" + (s.matchConfig.windEnabled ? 1 : 0), "castle_max_hp=" + s.matchConfig.castleMaxHp,
    "hp_a=" + s.castles.A.hp, "hp_b=" + s.castles.B.hp, "max_hp=" + s.castles.A.maxHp, "bar_a=" + (s.barricadeIntact.A ? 1 : 0), "bar_b=" + (s.barricadeIntact.B ? 1 : 0),
    "mist=" + [m.A.activeTurnsLeft, m.A.usedCount, m.B.activeTurnsLeft, m.B.usedCount].join(":"), "effect=" + effCode(s), "effect_turns=" + effTurns(s), "effect_seed=" + seed,
    "last_global=" + kindCode(s.weatherCooldown.lastGlobal), "last_sky=" + kindCode(s.weatherCooldown.lastSky), "tornado_cd=" + s.weatherCooldown.tornado, "sky_cd=" + s.weatherCooldown.sky,
    "wind_x=" + Math.round((t?.wind ?? 0) * 1000), "wind_y=" + Math.round((t?.windY ?? 0) * 1000), "turn_no=" + (t?.number ?? 0), "turn_team=" + tcode(t?.team ?? "A"),
    "cursor_a=" + s.teamCursor.A, "cursor_b=" + s.teamCursor.B, "skip_a=" + s.skipTurns.A, "skip_b=" + s.skipTurns.B, extra].join(" ");
}

function compare(label: string, a: Record<string, string>, want: Record<string, number | string>): boolean {
  let ok = true;
  for (const [k, v] of Object.entries(want)) {
    T.fieldsCompared++;
    if (String(a[k]) !== String(v)) { ok = false; if (mismatches.length < 25) mismatches.push(label + " " + k + ": rust=" + a[k] + " ts=" + v); }
  }
  return ok;
}

function turnFields(s2: RoomState): Record<string, number | string> {
  const m = s2.arcaneMist;
  return { rng: s2.rngState, hp_a: s2.castles.A.hp, hp_b: s2.castles.B.hp, bar_a: s2.barricadeIntact.A ? 1 : 0, bar_b: s2.barricadeIntact.B ? 1 : 0,
    mist: [m.A.activeTurnsLeft, m.A.usedCount, m.B.activeTurnsLeft, m.B.usedCount].join(":"), effect: effCode(s2), effect_turns: effTurns(s2),
    last_global: kindCode(s2.weatherCooldown.lastGlobal), last_sky: kindCode(s2.weatherCooldown.lastSky), tornado_cd: s2.weatherCooldown.tornado, sky_cd: s2.weatherCooldown.sky,
    next_team: tcode(s2.turn!.team), shooter: s2.turn!.shooterId === "castle-siege-ai" ? "@ai" : s2.turn!.shooterId,
    cursor_a: s2.teamCursor.A, cursor_b: s2.teamCursor.B, skip_a: s2.skipTurns.A, skip_b: s2.skipTurns.B };
}

/** The tornado/dragon the TS engine stored must equal the one rebuilt from the Rust answer's effect_seed. */
function hazardsMatch(label: string, s2: RoomState, seed: number): boolean {
  if (s2.worldEvent.kind === "tornado") { T.hazardsRebuilt++; return compare(label, { v: JSON.stringify(makeVortex(new Rng(seed))) }, { v: JSON.stringify(s2.worldEvent.vortex) }); }
  if (s2.worldEvent.kind === "dragon") { T.hazardsRebuilt++; return compare(label, { v: JSON.stringify(makeDragonBlocker(new Rng(seed))) }, { v: JSON.stringify(s2.worldEvent.dragon) }); }
  return true;
}

let cid = 0;
const cmd = (userId: string, command: Record<string, unknown>): RoomInput => ({ kind: "command", userId, command: { ...command, commandId: "cmd-" + String(++cid).padStart(8, "0") } as never });
const rm = new Rng(777);
for (let g = 0; g < nMatches; g++) {
  let now = Date.UTC(2026, 11, 24, 12, 0, 0) + g * 1000;
  const seed = (rm.int(1, 0xfffffffe) >>> 0) || 1;
  let s = createRoom({ roomId: "room-" + g, now, seed });
  const step = (input: RoomInput): RoomState => { const r = reduce(s, input, now); s = r.state; return s; };
  const layout = g % 4; // 0 solo vs AI (A), 1 solo vs AI (B), 2 1v1, 3 2v2
  const users = layout <= 1 ? ["u1"] : layout === 2 ? ["u1", "u2"] : ["u1", "u2", "u3", "u4"];
  for (const u of users) step({ kind: "connect", userId: u, name: u });
  users.forEach((u, i) => step(cmd(u, { type: "JOIN_TEAM", team: layout === 1 ? "B" : i % 2 === 0 ? "A" : "B" })));
  step(cmd("u1", { type: "set_match_config", config: { effectsEnabled: rm.next() < 0.85, windEnabled: rm.next() < 0.8, castleMaxHp: [100, 200, 300, 500][rm.int(0, 3)] } }));
  for (const u of users) step(cmd(u, { type: "SET_READY", ready: true }));
  // START
  let pre = s;
  const startAns = kv(rust(inputOf(pre, "start", now, 0)));
  step(cmd("u1", { type: "START_GAME" }));
  T.transitions++; T.starts++;
  let effSeed = Number(startAns.effect_seed);
  let ok = compare("start#" + g, startAns, { ...turnFields(s), match_id: s.matchId!, map_seed: s.map.seed, wind_x: Math.round(s.turn!.wind * 1000), wind_y: Math.round(s.turn!.windY * 1000), lead: s.turn!.startedAt - now }) && hazardsMatch("start#" + g, s, effSeed);
  if (ok) T.equal++;
  for (let turn = 0; turn < 120 && s.phase === "playing" && s.turn; turn++) {
    const t = s.turn;
    pre = s;
    // occasionally drop / restore a non-shooting player in 2v2 (exercises offline-skipping rotation)
    if (layout === 3 && rm.next() < 0.1) { const u = users[rm.int(0, 3)]!; if (u !== t.shooterId) step(s.players.find((p) => p.userId === u)!.connected ? { kind: "disconnect", userId: u } : { kind: "connect", userId: u, name: u }); pre = s; }
    const ai = t.shooterId === "castle-siege-ai";
    const timeout = !ai && rm.next() < 0.08;
    let kind: string, extra = "";
    if (ai) { now = nextAlarmAt(s, now)!; kind = "ai"; }
    else if (timeout) { now = t.endsAt; kind = "advance"; }
    else {
      now = Math.max(now, t.startedAt) + rm.int(0, 40000);
      const weapon = rm.int(0, 3);
      const angle = rm.int(15000, 70000), power = rm.int(450, 1000);
      kind = "shot"; extra = "weapon=" + weapon + " angle=" + angle + " power=" + power;
      if (weapon === 3 && s.worldEvent.kind === "dragon") extra = "weapon=1 angle=" + angle + " power=" + power;
    }
    const ans = kv(rust(inputOf(pre, kind, now, effSeed, extra)));
    if (kind === "ai" || kind === "advance") step({ kind: "alarm" });
    else { const e = kv("x " + extra); step(cmd(t.shooterId, { type: "SHOOT", weapon: WEAPONS[Number(e.weapon)], angleDeg: Number(e.angle) / 1000, power: Number(e.power) / 1000 })); }
    T.transitions++;
    if (kind === "ai") T.aiShots++; else if (kind === "advance") T.timeouts++; else T.humanShots++;
    const label = kind + "#" + g + "." + turn;
    if (s === pre) { mismatches.push(label + ": TS did not transition"); break; }
    if (kind === "advance") {
      ok = compare(label, ans, { ...turnFields(s), winner: 2, lead: 0 }) && compare(label, { d: String(s.turn!.startedAt - now) }, { d: showcaseRunMs(Number(ans.exits), Number(ans.arrivals)) });
    } else {
      const sh = s.lastShot!;
      const shot = { weapon: WEAPONS.indexOf(sh.weapon), angle: Math.round(sh.angleDeg * 1000), power: Math.round(sh.power * 1000), hit_team: tcode(sh.hitTeam), part: PART.indexOf(sh.hitPart),
        miss: sh.miss ? MISS.indexOf(sh.miss) : 0, damage: sh.damage, critical: sh.critical ? 1 : 0, proc: sh.proc === "crit" ? 1 : sh.proc === "burn" ? 2 : 0,
        bar_team: tcode(sh.barricadeTeam), stand_team: tcode(sh.lastStandTeam), impact_x: Math.round(sh.impactX * 1000), impact_y: Math.round(sh.impactY * 1000),
        duration: sh.durationMs, dragon_clock: sh.dragonClockMs, lead: sh.durationMs, winner: tcode(s.winner), rng: s.rngState, hp_a: s.castles.A.hp, hp_b: s.castles.B.hp };
      if (s.phase === "finished") { T.matchesFinished++; ok = compare(label, ans, shot); ok = compare(label, { fin: String(s.finishedAt! - now) }, { fin: Number(ans.lead) }) && ok; }
      else {
        const showcase = showcaseRunMs(Number(ans.exits), Number(ans.arrivals));
        const tsEff = effectTransitions({ worldEvent: sh.miss === "dragon_block" ? { kind: "none" } : pre.worldEvent, skyWeather: pre.skyWeather, arcaneMist: pre.arcaneMist }, s);
        ok = compare(label, ans, { ...shot, ...turnFields(s), dragon_hit: sh.miss === "dragon_block" ? 1 : 0, exits: tsEff.exits.length, arrivals: tsEff.arrivals.length })
          && compare(label, { d: String(s.turn!.startedAt - now) }, { d: Number(ans.lead) + 2000 + (ans.dragon_hit === "1" ? 2800 : 0) + showcase });
      }
    }
    if (ok && s.phase === "playing") ok = hazardsMatch(label, s, Number(ans.effect_seed));
    if (ans.effect_seed !== undefined && s.phase === "playing") effSeed = Number(ans.effect_seed);
    if (ok) T.equal++;
  }
}
const t2 = performance.now();
const report = { shots: counts, shotParity: counts.equal + "/" + counts.shots, transitions: T, transitionParity: T.equal + "/" + T.transitions,
  wallMs: { shots: Math.round(t1 - t0), transitions: Math.round(t2 - t1) }, mismatches };
writeFileSync(new URL("./out/parity-report.json", import.meta.url), JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 2));
