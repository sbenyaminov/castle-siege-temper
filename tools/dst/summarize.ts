// Sums temper-sim-app run outputs and checks Castle Siege invariants over every trace and final record:
//   node tools/dst/summarize.ts <out.json>...
import { readFileSync } from "node:fs";
type Json = null | boolean | number | string | Json[] | { [k: string]: Json };
type Outcome = { step: number; now_ms: number; cause?: string; record: string; action?: string; applied?: boolean; module_call?: string; ended?: string; refused?: Json };
type Out = { outcomes: Outcome[]; final_records: Record<string, Record<string, Json>>; trace_hash: string };

const A = { runs: 0, steps: 0, requests: 0, timers: 0, messages: 0, moduleCalls: 0, moduleAnswered: 0, applied: 0, refused: 0, roomHours: 0, virtualHours: 0,
  rooms: 0, matchesStarted: 0, matchesFinished: 0, shots: 0, aiShots: 0, humanShots: 0, timeouts: 0, turns: 0, disconnects: 0, reconnects: 0, idleClosures: 0,
  refusedShots: 0, invariantChecks: 0, violations: [] as string[], traceHashes: [] as string[] };
const bad = (ok: boolean, what: string): void => { A.invariantChecks++; if (!ok && A.violations.length < 20) A.violations.push(what); };
const keysOf = (v: Json | undefined): string => (Array.isArray(v) ? v.map((e) => (Array.isArray(e) ? String(e[0]) : "?")).sort().join(",") : "");
const STATUSES = new Set(["Lobby", "MatchIntro", "ActiveTurn", "ShootRequested", "ProjectileInFlight", "ShotSettle", "Retaliation", "EffectDeparting", "EffectArriving", "TurnTransition", "Finished", "Closed"]);

for (const file of process.argv.slice(2)) {
  const o = JSON.parse(readFileSync(file, "utf8")) as Out;
  A.runs++;
  A.traceHashes.push(o.trace_hash);
  const first = o.outcomes[0]?.now_ms ?? 0, last = o.outcomes[o.outcomes.length - 1]?.now_ms ?? 0;
  A.virtualHours += (last - first) / 3600_000;
  const opened = new Map<string, number>(), closed = new Map<string, number>(), pendingShot = new Map<string, boolean>();
  for (const x of o.outcomes) {
    A.steps++;
    if (x.module_call) { A.moduleCalls++; if (x.ended === "answered") A.moduleAnswered++; bad(x.ended === "answered", "module call " + x.record + " step " + x.step + " ended " + x.ended); continue; }
    if (x.cause === "request") A.requests++; else if (x.cause === "timer") A.timers++; else if (x.cause === "message") A.messages++;
    if (!x.applied) { A.refused++; if (x.action === "shoot") A.refusedShots++; continue; }
    A.applied++;
    const r = x.record;
    switch (x.action) {
      case "open_room": opened.set(r, x.now_ms); break;
      case "idle_cleanup": closed.set(r, x.now_ms); A.idleClosures++; break;
      case "start_game": A.matchesStarted++; break;
      case "record_result": A.matchesFinished++; break;
      case "shoot": case "ai_fire":
        if (x.action === "ai_fire") A.aiShots++; else A.humanShots++;
        bad(!pendingShot.get(r), "two shots without a resolution in " + r + " at step " + x.step); pendingShot.set(r, true); break;
      case "shot_resolved": A.shots++; A.turns++; bad(pendingShot.get(r) === true, "resolution without a shot in " + r + " step " + x.step); pendingShot.set(r, false); break;
      case "turn_advanced": A.turns++; break;
      case "turn_timeout": A.timeouts++; break;
      case "disconnect": A.disconnects++; break;
      case "connect": A.reconnects++; break;
      case "engine_failed": bad(false, "engine_failed in " + r); break;
    }
  }
  for (const [r, t] of opened) A.roomHours += ((closed.get(r) ?? last) - t) / 3600_000;
  for (const [id, f] of Object.entries(o.final_records)) {
    if (!id.startsWith("GameRoom")) continue;
    A.rooms++;
    const n = (k: string): number => (typeof f[k] === "number" ? (f[k] as number) : NaN);
    bad(STATUSES.has(String(f.status)), id + " status " + String(f.status));
    bad(n("hp_a") >= 0 && n("hp_a") <= n("max_hp") && n("hp_b") >= 0 && n("hp_b") <= n("max_hp"), id + " hp out of range");
    bad(n("mist_a_used") >= 0 && n("mist_a_used") <= 2 && n("mist_b_used") >= 0 && n("mist_b_used") <= 2, id + " mist uses");
    bad(n("mist_a_left") >= 0 && n("mist_a_left") <= 4 && n("mist_b_left") >= 0 && n("mist_b_left") <= 4, id + " mist turns");
    bad(n("skip_a") >= 0 && n("skip_b") >= 0, id + " negative skips");
    const k = keysOf(f.p_name);
    bad(k === keysOf(f.p_team) && k === keysOf(f.p_ready) && k === keysOf(f.p_online) && k === keysOf(f.p_joined), id + " player columns disagree");
    bad(keysOf(f.p_name).split(",").filter(Boolean).length <= 8, id + " more than 8 players");
    if (f.status === "Finished") {
      bad(f.winner !== null && f.end_reason !== "NotEnded", id + " finished without winner/reason");
      if (f.end_reason === "CastleDestroyed") bad((f.winner === "TeamA" ? n("hp_b") : n("hp_a")) === 0, id + " destroyed castle has hp");
    }
    bad((f.effect === "NoEffect") === (n("effect_turns") === 0) || f.status === "Lobby" || f.status === "Finished" || f.status === "Closed", id + " effect/turns mismatch");
  }
}
const { traceHashes, ...rest } = A;
console.log(JSON.stringify({ ...rest, roomHours: Math.round(A.roomHours * 10) / 10, virtualHours: Math.round(A.virtualHours * 10) / 10, distinctTraceHashes: new Set(traceHashes).size, firstTraceHash: traceHashes[0] }, null, 1));
