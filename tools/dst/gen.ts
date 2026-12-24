// Generates a deterministic-simulation request for temper-sim-app: many Castle Siege rooms played for hours of
// virtual time by scripted players (solo vs AI, 1v1, 2v2) who shoot, idle, drop, come back and rematch.
//   node tools/dst/gen.ts <seed> <rooms> <hours> <bundle dir> <bundle hash> > request.json
type Json = null | boolean | number | string | Json[] | { [k: string]: Json };
type Move = { action: string; record: string; input: Record<string, Json>; principal: { subject: string }; at_ms: number };

const [seedArg, roomsArg, hoursArg, bundle, hash] = process.argv.slice(2);
const seed = Number(seedArg), rooms = Number(roomsArg), hours = Number(hoursArg);
let s = seed >>> 0 || 1;
const rnd = (): number => { s = (s + 0x6d2b79f5) >>> 0; let t = s; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
const int = (a: number, b: number): number => a + Math.floor(rnd() * (b - a + 1));
const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)]!;

const start = 1798000000000;
const end = start + hours * 3600_000;
const moves: Move[] = [];
const WEAPONS = ["BallistaArrow", "CatapultBoulder", "ArcaneFireball", "DragonStrike"] as const;
for (let r = 0; r < rooms; r++) {
  const room = "GameRoom('d" + seed + "-" + r + "')";
  const n = pick([1, 2, 2, 4]);
  const who = Array.from({ length: n }, (_, i) => "p" + seed + "-" + r + "-" + i);
  const t0 = start + int(0, 60_000);
  const mv = (i: number, action: string, at: number, input: Record<string, Json> = {}): void => { if (at < end) moves.push({ action, record: room, input, principal: { subject: who[i]! }, at_ms: at }); };
  mv(0, "open_room", t0, { name: "P0", lobby: "global", board: "global" });
  for (let i = 1; i < n; i++) mv(i, "join", t0 + i * 500, { name: "P" + i });
  const rematch = (at: number): void => {
    for (let i = 0; i < n; i++) mv(i, "join_team", at + 100 + i * 10, { team: i % 2 === 0 ? "TeamA" : "TeamB" });
    if (rnd() < 0.5) {
      // Opt[...] inputs: Some(x) is written x, None is the key left out.
      const hp = pick([0, 100, 200, 300]);
      mv(0, "set_match_config", at + 200, { effects_enabled: rnd() < 0.8, wind_enabled: rnd() < 0.8, ...(hp ? { castle_max_hp: hp } : {}) });
    }
    for (let i = 0; i < n; i++) mv(i, "set_ready", at + 300 + i * 10, { ready: true });
    mv(0, "start_game", at + 500);
  };
  rematch(t0 + 3000);
  const away = new Map<number, number>();
  for (let t = t0 + 8000; t < end; t += int(6000, 24000)) {
    for (let i = 0; i < n; i++) {
      if ((away.get(i) ?? 0) > t) continue;
      const roll = rnd();
      if (roll < 0.012) { mv(i, "disconnect", t); const back = t + int(20_000, 120_000); away.set(i, back); mv(i, "connect", back); continue; }
      if (roll < 0.05) { mv(i, "join", t, { name: "P" + i }); continue; } // a player removed in the lobby comes back (refused if still in)
      if (roll < 0.11) continue; // idles this beat (turn timeouts happen)
      mv(i, "shoot", t + i * 37, { weapon: pick(WEAPONS), angle_milli: int(15_000, 75_000), power_milli: int(45_000, 98_000) });
    }
    // After a match ends the owner calls a rematch (refused while a match is on, which is part of the test).
    if (rnd() < 0.12) { mv(0, "return_to_lobby", t + 900); rematch(t + 1000); }
  }
}
moves.sort((a, b) => a.at_ms - b.at_ms);
process.stdout.write(JSON.stringify({ clock_start_ms: start, seed, grants: [{ subject: "dst-owner", role: "owner" }], moves, run_until_ms: end, oracles: {}, limits: { steps: 50_000_000, oracle_cost: 0 }, bundle_hash: hash, bundle }));
