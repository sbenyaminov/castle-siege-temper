import { AI_SHOOTER_ID, AI_THINK_MS, chooseAiShot } from "./ai";
import { Rng } from "./clock";
import { GAME_PACING, openingShowcaseMs } from "./pacing";
import { clampAngle, clampPower, clampWindY, simulateShot, MAX_WIND } from "./physics";
import { CRIT_CHANCE, damageFor, procFor, type DamageProc } from "./weapons";
import {
  GAME_SLUG,
  MAX_PLAYERS,
  type ClientCommand,
  type CommandWithId,
  type ErrorCode,
  type PlayerStats,
  type RoomPlayer,
  type RoomState,
  type ServerEvent,
  type ShotRecord,
  type TeamIdT,
  TEAM_NAME_MAX,
  DEFAULT_MATCH_CONFIG,
  IDLE_TIMEOUT_MS,
  resolveTeamName,
  clampCastleMaxHp,
} from "./protocol";
import {
  CASTLE_MAX_HP,
  ARCANE_MIST_MAX_USES,
  ARCANE_MIST_TURNS,
  MAX_EVENT_TURNS,
  MAX_WIND_MPH,
  MIN_WIND_MPH,
  windToMph,
  NO_ARCANE_MIST,
  NO_SKY_WEATHER,
  NO_WEATHER_COOLDOWN,
  NO_WORLD_EVENT,
  activeGlobalEffect,
  cooldownAfterEnd,
  advanceArcaneMist,
  advanceWeather,
  damageStage,
  effectShowcaseMs,
  hazardsOf,
  initialWeather,
  isValidMapConfig,
  mapFromSeed,
  otherTeam,
  windVectorForMatch,
  NO_WIND,
  type WeatherSlots,
  type TeamId,
} from "./world-map";

/** Retaliation damage the sky dragon deals to the firing team's OWN castle when a shot hits him. */
export const DRAGON_RETALIATION_DAMAGE = 50;

/**
 * The River Dragon's patrol clock: ms since the match started (server-authoritative). A shot stores the value at launch
 * (ShotRecord.dragonClockMs), so every client replays the exact same moving dragon, and a player's timing matters.
 */
export function dragonClockAt(s: Pick<RoomState, "startedAt" | "createdAt">, now: number): number {
  return Math.max(0, Math.round(now - (s.startedAt ?? s.createdAt)));
}
import type { GameResult } from "../results-schema";

/**
 * THE authoritative Castle Siege state machine. Pure: (state, input, now) -> { state, effects }.
 * No I/O, no clocks, no randomness except the PRNG whose state lives inside RoomState. The GameRoom Durable Object
 * persists the returned state, delivers the effects and schedules nextAlarmAt(state); tests drive it with SimClock.
 *
 * Phases:  lobby --START_GAME(owner, all ready, ≥1 player)--> playing --castle hp 0 | abandoned--> finished
 *
 * Solo vs AI: when one team has 0 players at START_GAME it becomes state.aiTeam. Its turns carry shooterId
 * AI_SHOOTER_ID; nextAlarmAt schedules the alarm AI_THINK_MS after the AI turn starts, and that alarm runs
 * chooseAiShot (seeded, real physics) through the exact same resolveShot pipeline a human SHOOT uses.
 */

/** Each shooter gets up to 1 minute per turn (the HUD timer turns pulsing red for the last 10 s). See pacing.ts. */
export const TURN_MS = GAME_PACING.TURN_MS;
/** Seconds left at which the HUD turn timer turns red and pulses. */
export const TURN_WARNING_S = GAME_PACING.TURN_WARNING_S;
/** Beat after a shot lands before anything else happens / the next turn's timer starts (see pacing.ts). */
export const SHOT_SETTLE_MS = GAME_PACING.POST_SHOT_DELAY_MS;
/** Clock-skew tolerance for a SHOOT that arrives just before the turn clock starts (clients gate on it too). */
export const FIRE_EARLY_GRACE_MS = 300;
/** When the active shooter drops mid-turn, they get at most this long to come back before the turn moves on. */
export const SHOOTER_RECONNECT_GRACE_MS = 8_000;
/** Every player offline this long during play -> match ends as abandoned. */
export const ABANDON_MS = 5 * 60_000;
/** Finished rooms (and empty lobbies) wipe their Durable Object storage after this long. */
export const CLEANUP_MS = 5 * 60_000;
/** Re-exported from protocol.ts: lobbies AND live matches close after this long without real human activity. */
export { IDLE_TIMEOUT_MS };
/** Result webhook retry cadence until Vercel accepts it. */
export const RESULT_RETRY_MS = 30_000;
const RECENT_COMMANDS = 128;

export type RoomInput =
  | { readonly kind: "connect"; readonly userId: string; readonly name: string }
  | { readonly kind: "disconnect"; readonly userId: string }
  | { readonly kind: "command"; readonly userId: string; readonly command: Exclude<ClientCommand, { type: "AUTH" }> }
  | { readonly kind: "alarm" }
  | { readonly kind: "result_reported" };

export type Target = { readonly to: "all" } | { readonly to: "user"; readonly userId: string } | { readonly to: "others"; readonly userId: string };

export type Effect =
  | { readonly type: "send"; readonly target: Target; readonly event: ServerEvent }
  | { readonly type: "report_result"; readonly result: GameResult }
  | { readonly type: "cleanup" };

export type ReduceResult = { readonly state: RoomState; readonly effects: readonly Effect[]; readonly changed: boolean };

// ── Construction ────────────────────────────────────────────────────────────────────────────────────────────────

const emptyStats = (): PlayerStats => ({ shots: 0, hits: 0, crits: 0, damage: 0 });

const fullCastles = (maxHp: number = CASTLE_MAX_HP): RoomState["castles"] => ({
  A: { team: "A", hp: maxHp, maxHp, stage: "intact" },
  B: { team: "B", hp: maxHp, maxHp, stage: "intact" },
});

/** An empty room. The first authenticated player to connect becomes its owner. */
export function createRoom(input: { roomId: string; now: number; seed: number }): RoomState {
  return {
    roomId: input.roomId,
    gameSlug: GAME_SLUG,
    version: 0,
    phase: "lobby",
    ownerId: "",
    map: mapFromSeed(input.seed >>> 0),
    players: [],
    castles: fullCastles(),
    turn: null,
    teamCursor: { A: -1, B: -1 },
    skipTurns: { A: 0, B: 0 },
    worldEvent: NO_WORLD_EVENT,
    skyWeather: NO_SKY_WEATHER,
    weatherCooldown: NO_WEATHER_COOLDOWN,
    arcaneMist: NO_ARCANE_MIST,
    teamNames: { A: null, B: null },
    matchConfig: DEFAULT_MATCH_CONFIG,
    barricadeIntact: { A: true, B: true },
    matchId: null,
    aiTeam: null,
    winner: null,
    endReason: null,
    stats: {},
    lastShot: null,
    createdAt: input.now,
    startedAt: null,
    finishedAt: null,
    allOfflineSince: input.now,
    lastActivityAt: input.now,
    rngState: input.seed >>> 0,
    recentCommands: [],
    resultReported: false,
  };
}

// ── Helpers ─────────────────────────────────────────────────────────────────────────────────────────────────────

const snapshot = (s: RoomState, now: number, you: string | null, reason: Extract<ServerEvent, { type: "STATE_SNAPSHOT" }>["reason"]): ServerEvent => ({
  type: "STATE_SNAPSHOT",
  state: s,
  serverTime: now,
  you,
  reason,
});
const toAll = (event: ServerEvent): Effect => ({ type: "send", target: { to: "all" }, event });
const toUser = (userId: string, event: ServerEvent): Effect => ({ type: "send", target: { to: "user", userId }, event });
const toOthers = (userId: string, event: ServerEvent): Effect => ({ type: "send", target: { to: "others", userId }, event });

function error(s: RoomState, userId: string, code: ErrorCode, message: string, commandId?: string): ReduceResult {
  return { state: s, changed: false, effects: [toUser(userId, { type: "ERROR", code, message, ...(commandId ? { commandId } : {}) })] };
}

const findPlayer = (s: RoomState, userId: string): RoomPlayer | undefined => s.players.find((p) => p.userId === userId);
const roster = (s: RoomState, team: TeamId): RoomPlayer[] => s.players.filter((p) => p.team === team);

/** Immutable update + version bump. */
function bump(s: RoomState, patch: Partial<RoomState>): RoomState {
  return { ...s, ...patch, version: s.version + 1 };
}

function remember(s: RoomState, userId: string, commandId: string): string[] {
  return [...s.recentCommands, userId + ":" + commandId].slice(-RECENT_COMMANDS);
}

/**
 * Picks the next shooter: alternate teams, rotate fairly within a team, skip offline players.
 * Summon Dragon skip: the rotation candidate is normally the other team; if that team has queued skipTurns it loses this
 * turn (one skip consumed) and the previous team shoots again, so the opponent gets two turns in a row. If BOTH teams
 * have queued skips, both consume one and the normal alternation stands.
 */
function nextTurn(s: RoomState, rng: Rng, now: number, startDelayMs: number): Pick<RoomState, "turn" | "teamCursor" | "skipTurns"> {
  const prev = s.turn;
  const skipTurns = { ...s.skipTurns };
  let first: TeamId = prev ? otherTeam(prev.team) : rng.next() < 0.5 ? "A" : "B";
  if (prev) {
    const cand = first;
    const prevTeam = prev.team;
    if (skipTurns[cand] > 0 && skipTurns[prevTeam] > 0) {
      skipTurns[cand] -= 1;
      skipTurns[prevTeam] -= 1;
    } else if (skipTurns[cand] > 0) {
      skipTurns[cand] -= 1;
      first = prevTeam;
    }
  }
  const order: TeamId[] = [first, otherTeam(first)];
  const cursor = { ...s.teamCursor };
  const startedAt = now + startDelayMs;
  const number = (prev?.number ?? 0) + 1;
  // One constant wind for the whole match (1–15 mph), or none.
  const wv = s.matchConfig.windEnabled ? windVectorForMatch(s.map.seed) : NO_WIND;
  const wind = wv.x;
  const windY = wv.y;
  const pickIn = (team: TeamId, requireConnected: boolean): RoomPlayer | null => {
    const r = roster(s, team);
    for (let k = 1; k <= r.length; k++) {
      const idx = (((cursor[team] + k) % r.length) + r.length) % r.length;
      const p = r[idx];
      if (p && (!requireConnected || p.connected)) {
        cursor[team] = idx;
        return p;
      }
    }
    return null;
  };
  if (s.aiTeam) {
    // Solo vs AI: strict alternation. The AI team always takes its turn; the human team rotates its roster (an offline
    // human keeps the turn until it times out, so the AI never gets free back-to-back shots at a dropped player).
    const team = order[0]!;
    if (team === s.aiTeam) {
      return { teamCursor: cursor, skipTurns, turn: { number, team, shooterId: AI_SHOOTER_ID, startedAt, endsAt: startedAt + TURN_MS, wind, windY } };
    }
    const human = pickIn(team, true) ?? pickIn(team, false);
    if (!human) return { turn: null, teamCursor: cursor, skipTurns };
    return { teamCursor: cursor, skipTurns, turn: { number, team, shooterId: human.userId, startedAt, endsAt: startedAt + TURN_MS, wind, windY } };
  }
  // Prefer a connected shooter (other team first); if nobody is online, keep the rotation going so state stays valid
  // (the abandon timer ends the match).
  const shooter = pickIn(order[0]!, true) ?? pickIn(order[1]!, true) ?? pickIn(order[0]!, false) ?? pickIn(order[1]!, false);
  if (!shooter) return { turn: null, teamCursor: cursor, skipTurns };
  return {
    teamCursor: cursor,
    skipTurns,
    turn: { number, team: shooter.team, shooterId: shooter.userId, startedAt, endsAt: startedAt + TURN_MS, wind, windY },
  };

}

/** Shift a freshly started turn (timer + AI fire time) back by ms, e.g. to let an effect showcase play first. */
function delayTurn<T extends Pick<RoomState, "turn">>(t: T, ms: number): T {
  if (!t.turn || ms <= 0) return t;
  return { ...t, turn: { ...t.turn, startedAt: t.turn.startedAt + ms, endsAt: t.turn.endsAt + ms } };
}

type WeatherFields = Pick<RoomState, "worldEvent" | "skyWeather" | "weatherCooldown">;
const weatherFields = (w: Required<WeatherSlots>): WeatherFields => ({
  worldEvent: w.worldEvent,
  skyWeather: w.skyWeather.kind === "lightning_storm" ? { kind: "lightning_storm", turnsLeft: w.skyWeather.turnsLeft, bubbles: [...w.skyWeather.bubbles] } : w.skyWeather,
  weatherCooldown: { ...w.cooldown },
});

/** Weather slots (+ anti-streak cooldowns) + Arcane Mist after one completed turn (shot or timeout). */
function advanceAfterTurn(s: RoomState, completedTurn: number, rng: Rng): WeatherFields & { arcaneMist: RoomState["arcaneMist"] } {
  const weather = s.matchConfig.effectsEnabled
    ? weatherFields(advanceWeather({ worldEvent: s.worldEvent, skyWeather: s.skyWeather, cooldown: s.weatherCooldown }, completedTurn, rng, s.map))
    : { worldEvent: NO_WORLD_EVENT, skyWeather: NO_SKY_WEATHER, weatherCooldown: NO_WEATHER_COOLDOWN };
  if (!s.matchConfig.effectsEnabled) return { ...weather, arcaneMist: NO_ARCANE_MIST };
  const arcaneMist = advanceArcaneMist(s.arcaneMist, { A: s.castles.A.hp, B: s.castles.B.hp }, completedTurn, rng, {
    A: s.castles.A.maxHp,
    B: s.castles.B.maxHp,
  });
  return { ...weather, arcaneMist };
}

function finish(s: RoomState, now: number, winner: TeamId | null, reason: NonNullable<RoomState["endReason"]>): RoomState {
  return { ...s, phase: "finished", turn: null, winner, endReason: reason, finishedAt: now, resultReported: false };
}

/** Lobby: earliest joiner remaining becomes owner; nobody left -> "" (next connector owns the room). */
function promoteOwner(players: RoomPlayer[], ownerId: string): string {
  if (players.some((p) => p.userId === ownerId)) return ownerId;
  return players[0]?.userId ?? "";
}

// ── Reducer ─────────────────────────────────────────────────────────────────────────────────────────────────────

export function reduce(s: RoomState, input: RoomInput, now: number): ReduceResult {
  switch (input.kind) {
    case "connect":
      return onConnect(s, input.userId, input.name, now);
    case "disconnect":
      return onDisconnect(s, input.userId, now);
    case "command":
      return onCommand(s, input.userId, input.command, now);
    case "alarm":
      return onAlarm(s, now);
    case "result_reported":
      return s.resultReported ? { state: s, effects: [], changed: false } : { state: bump(s, { resultReported: true }), effects: [], changed: true };
  }
}

function onConnect(s: RoomState, userId: string, name: string, now: number): ReduceResult {
  const existing = findPlayer(s, userId);
  if (existing) {
    // Auto-rejoin: same userId from a fresh JWT. One snapshot = full catch-up (no physics replay).
    // A human (re)connect is real activity, so it restarts the 5-minute idle window (persisted).
    if (existing.connected) {
      const touched = bump(s, { lastActivityAt: now });
      return { state: touched, changed: true, effects: [toUser(userId, snapshot(touched, now, userId, "sync"))] };
    }
    const players = s.players.map((p) => (p.userId === userId ? { ...p, connected: true } : p));
    const next = bump(s, { players, allOfflineSince: null, lastActivityAt: now });
    return {
      state: next,
      changed: true,
      effects: [toUser(userId, snapshot(next, now, userId, "sync")), toOthers(userId, { type: "PLAYER_STATUS", userId, connected: true, version: next.version })],
    };
  }
  if (s.phase !== "lobby" || userId === AI_SHOOTER_ID) {
    // Not part of this match (or the reserved AI id): watch only.
    return { state: s, changed: false, effects: [toUser(userId, snapshot(s, now, null, "sync"))] };
  }
  if (s.players.length >= MAX_PLAYERS) {
    return {
      state: s,
      changed: false,
      effects: [toUser(userId, { type: "ERROR", code: "ROOM_FULL", message: "This room is full (8 players)." }), toUser(userId, snapshot(s, now, null, "sync"))],
    };
  }
  const team: TeamId = roster(s, "A").length <= roster(s, "B").length ? "A" : "B";
  const player: RoomPlayer = { userId, name, team, ready: false, connected: true, joinedAt: now };
  const players = [...s.players, player];
  const next = bump(s, {
    players,
    ownerId: s.ownerId && findPlayer(s, s.ownerId) ? s.ownerId : userId,
    allOfflineSince: null,
    lastActivityAt: now,
    stats: { ...s.stats, [userId]: emptyStats() },
  });
  return { state: next, changed: true, effects: [toUser(userId, snapshot(next, now, userId, "sync")), toOthers(userId, snapshot(next, now, null, "lobby"))] };
}

function removeFromLobby(s: RoomState, userId: string, now: number): RoomState {
  const players = s.players.filter((p) => p.userId !== userId);
  const stats = { ...s.stats };
  delete stats[userId];
  return bump(s, { players, ownerId: promoteOwner(players, s.ownerId), stats, allOfflineSince: players.length ? null : now });
}

function onDisconnect(s: RoomState, userId: string, now: number): ReduceResult {
  const p = findPlayer(s, userId);
  if (!p) return { state: s, effects: [], changed: false };
  if (s.phase === "lobby") {
    const next = removeFromLobby(s, userId, now);
    return { state: next, changed: true, effects: [toAll(snapshot(next, now, null, "player_left"))] };
  }
  if (!p.connected) return { state: s, effects: [], changed: false };
  const players = s.players.map((x) => (x.userId === userId ? { ...x, connected: false } : x));
  const anyoneOnline = players.some((x) => x.connected);
  let turn = s.turn;
  // Non-blocking: if the active shooter drops, shorten their turn to a short reconnect grace window.
  if (s.phase === "playing" && turn && turn.shooterId === userId) turn = { ...turn, endsAt: Math.min(turn.endsAt, Math.max(now, turn.startedAt) + SHOOTER_RECONNECT_GRACE_MS) };
  const next = bump(s, { players, turn, allOfflineSince: anyoneOnline ? s.allOfflineSince : (s.allOfflineSince ?? now) });
  const effects: Effect[] = [toAll({ type: "PLAYER_STATUS", userId, connected: false, version: next.version })];
  if (turn !== s.turn) effects.push(toAll(snapshot(next, now, null, "sync")));
  return { state: next, changed: true, effects };
}

function onCommand(s: RoomState, userId: string, cmd: Exclude<ClientCommand, { type: "AUTH" }>, now: number): ReduceResult {
  const player = findPlayer(s, userId);
  if (!player) return error(s, userId, "NOT_IN_ROOM", "You are not a player in this room.", "commandId" in cmd ? cmd.commandId : undefined);

  if (cmd.type === "AIM") {
    if (s.phase !== "playing" || !s.turn) return error(s, userId, "WRONG_PHASE", "No match in progress.");
    if (s.turn.shooterId !== userId) return error(s, userId, "NOT_YOUR_TURN", "It is not your turn.");
    // Ephemeral live UI state: relayed, never stored (changed: false => no SQLite write).
    const aimEvent: ServerEvent = { type: "PLAYER_AIMING", userId, angleDeg: clampAngle(cmd.angleDeg), power: clampPower(cmd.power), weapon: cmd.weapon };
    const shooterTeam = s.turn.team;
    // Arcane Mist fairness: while the shooter's castle is hidden in mist, enemies never receive the live aim/weapon
    // frames at all (not even on the wire). Teammates still see them.
    if (s.arcaneMist[shooterTeam].activeTurnsLeft > 0) {
      const mates = s.players.filter((p) => p.userId !== userId && p.team === shooterTeam);
      return { state: s, changed: false, effects: mates.map((p) => toUser(p.userId, aimEvent)) };
    }
    return { state: s, changed: false, effects: [toOthers(userId, aimEvent)] };
  }

  // Idempotency: a retried command (same commandId) is acknowledged again but never re-applied.
  if (s.recentCommands.includes(userId + ":" + cmd.commandId)) {
    return {
      state: s,
      changed: false,
      effects: [toUser(userId, { type: "ACK", commandId: cmd.commandId, version: s.version }), toUser(userId, snapshot(s, now, userId, "duplicate"))],
    };
  }
  const r = applyCommand(s, player, cmd, now);
  if (!r.changed) return r;
  // Only a VALID human command that actually changed the room restarts the idle window (never AIM, retries or errors).
  const state = { ...r.state, recentCommands: remember(r.state, userId, cmd.commandId), lastActivityAt: now };
  // Rebuild events that embed the state so they carry the recentCommands update too.
  const effects = r.effects.map((e) => withState(e, state));
  return { state, changed: true, effects: [...effects, toUser(userId, { type: "ACK", commandId: cmd.commandId, version: state.version })] };
}

function withState(e: Effect, state: RoomState): Effect {
  if (e.type !== "send") return e;
  if (e.event.type === "STATE_SNAPSHOT" || e.event.type === "SHOT_RESOLVED") return { ...e, event: { ...e.event, state } };
  return e;
}

function applyCommand(s: RoomState, player: RoomPlayer, cmd: CommandWithId, now: number): ReduceResult {
  const userId = player.userId;
  const id = cmd.commandId;
  switch (cmd.type) {
    case "JOIN_TEAM": {
      if (s.phase !== "lobby") return error(s, userId, "WRONG_PHASE", "Teams are locked once the match starts.", id);
      if (player.team === cmd.team) return { state: bump(s, {}), changed: true, effects: [] };
      const players = s.players.map((p) => (p.userId === userId ? { ...p, team: cmd.team, ready: false } : p));
      const next = bump(s, { players });
      return { state: next, changed: true, effects: [toAll(snapshot(next, now, null, "lobby"))] };
    }
    case "return_to_lobby": {
      if (s.phase !== "finished") return error(s, userId, "WRONG_PHASE", "The match is not finished.", id);
      if (s.ownerId !== userId) return error(s, userId, "NOT_OWNER", "Only the room owner can return to the lobby.", id);
      const players = s.players.map((p) => ({ ...p, ready: false }));
      const next = bump(s, {
        phase: "lobby",
        players,
        castles: fullCastles(s.matchConfig.castleMaxHp),
        turn: null,
        teamCursor: { A: -1, B: -1 },
        skipTurns: { A: 0, B: 0 },
        worldEvent: NO_WORLD_EVENT,
        skyWeather: NO_SKY_WEATHER,
        weatherCooldown: NO_WEATHER_COOLDOWN,
        arcaneMist: NO_ARCANE_MIST,
        barricadeIntact: { A: true, B: true },
        matchId: null,
        aiTeam: null,
        winner: null,
        endReason: null,
        lastShot: null,
        startedAt: null,
        finishedAt: null,
        allOfflineSince: players.some((p) => p.connected) ? null : now,
        stats: Object.fromEntries(players.map((p) => [p.userId, emptyStats()])),
        resultReported: false,
      });
      const effects: Effect[] = [];
      if (!s.resultReported) effects.push({ type: "report_result", result: buildResult(s) });
      effects.push(toAll(snapshot(next, now, null, "lobby")));
      return { state: next, changed: true, effects };
    }
    case "set_match_config": {
      if (s.phase !== "lobby") return error(s, userId, "WRONG_PHASE", "Match settings can only be changed in the lobby.", id);
      if (s.ownerId !== userId) return error(s, userId, "NOT_OWNER", "Only the room owner can change match settings.", id);
      const c = cmd.config;
      const matchConfig = {
        effectsEnabled: c.effectsEnabled ?? s.matchConfig.effectsEnabled,
        windEnabled: c.windEnabled ?? s.matchConfig.windEnabled,
        castleMaxHp: c.castleMaxHp === undefined ? s.matchConfig.castleMaxHp : clampCastleMaxHp(c.castleMaxHp),
      };
      const next = bump(s, { matchConfig, castles: fullCastles(matchConfig.castleMaxHp) });
      return { state: next, changed: true, effects: [toAll(snapshot(next, now, null, "lobby"))] };
    }
    case "set_team_name": {
      if (s.phase !== "lobby") return error(s, userId, "WRONG_PHASE", "Team names can only be set in the lobby.", id);
      const trimmed = cmd.name.trim();
      if (trimmed.length > TEAM_NAME_MAX) return error(s, userId, "BAD_FRAME", "Team names can be at most 24 characters.", id);
      const teamNames = { ...s.teamNames, [player.team]: trimmed.length === 0 ? null : trimmed };
      const next = bump(s, { teamNames });
      return { state: next, changed: true, effects: [toAll(snapshot(next, now, null, "lobby"))] };
    }
    case "SET_READY": {
      if (s.phase !== "lobby") return error(s, userId, "WRONG_PHASE", "The match already started.", id);
      const players = s.players.map((p) => (p.userId === userId ? { ...p, ready: cmd.ready } : p));
      const next = bump(s, { players });
      return { state: next, changed: true, effects: [toAll(snapshot(next, now, null, "lobby"))] };
    }
    case "START_GAME": {
      if (s.phase !== "lobby") return error(s, userId, "WRONG_PHASE", "The match already started.", id);
      if (s.ownerId !== userId) return error(s, userId, "NOT_OWNER", "Only the room owner can start the match.", id);
      const sizeA = roster(s, "A").length;
      const sizeB = roster(s, "B").length;
      if (sizeA + sizeB < 1) return error(s, userId, "TEAM_EMPTY", "At least one player is needed.", id);
      if (!s.players.every((p) => p.ready && p.connected)) return error(s, userId, "NOT_ALL_READY", "Everyone must be ready.", id);
      // An empty side is played by the server AI.
      const aiTeam: TeamId | null = sizeA === 0 ? "A" : sizeB === 0 ? "B" : null;
      const rng = new Rng(s.rngState);
      const matchId = rng.uuid();
      const map = mapFromSeed(rng.int(0, 0xffffffff) >>> 0);
      const base: RoomState = {
        ...s,
        map,
        phase: "playing",
        castles: fullCastles(s.matchConfig.castleMaxHp),
        turn: null,
        teamCursor: { A: -1, B: -1 },
        skipTurns: { A: 0, B: 0 },
        ...weatherFields(s.matchConfig.effectsEnabled ? initialWeather(rng, map) : { worldEvent: NO_WORLD_EVENT, skyWeather: NO_SKY_WEATHER, cooldown: NO_WEATHER_COOLDOWN }),
        arcaneMist: NO_ARCANE_MIST,
        barricadeIntact: { A: true, B: true },
        matchId,
        aiTeam,
        winner: null,
        endReason: null,
        lastShot: null,
        startedAt: now,
        finishedAt: null,
        resultReported: false,
        stats: Object.fromEntries(s.players.map((p) => [p.userId, emptyStats()])),
      };
      // The match wind (if on) and any opening effect are announced center-stage first; the first turn's clock starts after.
      const opening = openingShowcaseMs(base.matchConfig.windEnabled, effectShowcaseMs({ worldEvent: NO_WORLD_EVENT, skyWeather: NO_SKY_WEATHER, arcaneMist: NO_ARCANE_MIST }, base));
      const t = delayTurn(nextTurn(base, rng, now, 0), opening);
      const next = bump(base, { ...t, rngState: rng.state });
      return { state: next, changed: true, effects: [toAll(snapshot(next, now, null, "start"))] };
    }
    case "LEAVE": {
      if (s.phase === "lobby") {
        const next = removeFromLobby(s, userId, now);
        return { state: next, changed: true, effects: [toAll(snapshot(next, now, null, "player_left"))] };
      }
      // Mid-match a leave is a disconnect: the castle keeps fighting with the rest of the team and they can rejoin.
      const r = onDisconnect(s, userId, now);
      return r.changed ? r : { state: bump(s, {}), changed: true, effects: [] };
    }
    case "SHOOT":
      return shoot(s, player, cmd, now);
  }
}

function shoot(s: RoomState, player: RoomPlayer, cmd: Extract<ClientCommand, { type: "SHOOT" }>, now: number): ReduceResult {
  const userId = player.userId;
  const turn = s.turn;
  if (s.phase !== "playing" || !turn) return error(s, userId, "WRONG_PHASE", "No match in progress.", cmd.commandId);
  if (turn.shooterId !== userId) return error(s, userId, "NOT_YOUR_TURN", "It is not your turn.", cmd.commandId);
  if (now > turn.endsAt) return error(s, userId, "TURN_EXPIRED", "Your turn timed out.", cmd.commandId);
  // No shots during downtime: the turn clock starts only after the post-shot beat and every announcement.
  if (now < turn.startedAt - FIRE_EARLY_GRACE_MS) return error(s, userId, "TURN_NOT_STARTED", "Wait for your turn to start.", cmd.commandId);
  if (cmd.weapon === "dragon_strike" && s.worldEvent.kind === "dragon") {
    return error(s, userId, "DRAGON_UNAVAILABLE", "The dragon is already in the sky. Summon Dragon is unavailable.", cmd.commandId);
  }
  return resolveShot(s, turn, userId, { weapon: cmd.weapon, angleDeg: cmd.angleDeg, power: cmd.power }, now);
}

/** THE shot pipeline shared by human SHOOT commands and AI alarms: physics, damage, procs, weather, Last Stand, turn. */
function resolveShot(
  s: RoomState,
  turn: NonNullable<RoomState["turn"]>,
  userId: string,
  cmd: { readonly weapon: ShotRecord["weapon"]; readonly angleDeg: number; readonly power: number },
  now: number,
  rngIn?: Rng,
): ReduceResult {
  const angleDeg = clampAngle(cmd.angleDeg);
  const power = clampPower(cmd.power);
  const wind = Math.max(-MAX_WIND, Math.min(MAX_WIND, turn.wind));
  const windY = clampWindY(turn.windY);
  const dragonClockMs = dragonClockAt(s, now);
  const r = simulateShot({ map: s.map, team: turn.team, weapon: cmd.weapon, angleDeg, power, wind, windY, hazards: hazardsOf(s.worldEvent), skyWeather: s.skyWeather, barricades: s.barricadeIntact, dragonClockMs });
  const outcome = r.outcome;
  const hit = outcome.kind === "hit" ? outcome : null;

  const castles = { ...s.castles };
  const barricadeIntact = { ...s.barricadeIntact };
  const barricadeTeam = outcome.kind === "miss" && outcome.miss === "barricade" ? (outcome.barricadeTeam ?? null) : null;
  if (barricadeTeam) barricadeIntact[barricadeTeam] = false;
  let worldEvent = s.worldEvent;
  let weatherCooldown = s.weatherCooldown;
  const dragonHit = outcome.kind === "miss" && outcome.miss === "dragon_block";
  let arcaneMist = s.arcaneMist;
  let lastStandTeam: TeamId | null = null;
  /** Apply damage to a castle, honoring the guaranteed 1-HP Last Stand (skipped on Center Core Instant KO). */
  const damageCastle = (t: TeamId, amount: number, allowLastStand = true): void => {
    const c = castles[t];
    let hp = Math.max(0, c.hp - amount);
    if (allowLastStand && hp <= 0 && c.hp > 0 && arcaneMist[t].usedCount === 0 && s.matchConfig.effectsEnabled) {
      hp = 1;
      arcaneMist = { ...arcaneMist, [t]: { activeTurnsLeft: ARCANE_MIST_TURNS, usedCount: 1 } };
      lastStandTeam = t;
    }
    castles[t] = { ...c, hp, stage: damageStage(hp, c.maxHp) };
  };
  if (dragonHit) {
    // RETALIATION: the middle dragon scorches the firing team's own castle and leaves.
    damageCastle(turn.team, DRAGON_RETALIATION_DAMAGE);
    worldEvent = NO_WORLD_EVENT;
    // He leaves early; the next round boundary brings a different effect.
    weatherCooldown = cooldownAfterEnd(weatherCooldown, "dragon");
  }
  // Symmetric crit/burn proc, rolled from the room's persisted seeded RNG on every castle hit.
  const rng = rngIn ?? new Rng(s.rngState);
  const proc: DamageProc = hit ? procFor(cmd.weapon, rng.next() < CRIT_CHANCE) : "none";
  // Slingshot out of the river tornado, pierced Lightning Storm bubbles, and Moonshot airtime stack; Center Core is TRUE INSTANT KO.
  const normalDealt = hit
    ? damageFor(cmd.weapon, hit.hitPart, { proc, tornado: r.vortexCaptured, lightningHits: r.lightningHits, airSec: r.airSec })
    : null;
  const isCoreKo = hit !== null && hit.hitPart === "core";
  const dealtTotal = hit && normalDealt ? (isCoreKo ? Math.min(10000, Math.max(castles[hit.hitTeam].hp, normalDealt.total)) : normalDealt.total) : 0;
  if (hit && normalDealt) damageCastle(hit.hitTeam, dealtTotal, !isCoreKo);
  const prev = s.stats[userId] ?? emptyStats();
  // Per-player stats are for humans only (the AI is not a player and never appears on the leaderboard).
  const stats =
    userId === AI_SHOOTER_ID
      ? s.stats
      : {
          ...s.stats,
          [userId]: {
            shots: prev.shots + 1,
            hits: prev.hits + (hit ? 1 : 0),
            crits: prev.crits + (proc !== "none" ? 1 : 0),
            damage: prev.damage + dealtTotal,
          },
        };
  const shot: ShotRecord = {
    turnNumber: turn.number,
    shooterId: userId,
    team: turn.team,
    weapon: cmd.weapon,
    angleDeg,
    power,
    wind,
    windY,
    hitTeam: r.hitTeam,
    hitPart: r.hitPart,
    miss: outcome.kind === "miss" ? outcome.miss : null,
    damage: dealtTotal,
    burn: 0,
    critical: hit ? hit.damage.critical : false,
    proc,
    barricadeBroken: barricadeTeam !== null,
    barricadeTeam,
    lastStandTriggered: lastStandTeam !== null,
    lastStandTeam,
    impactX: r.impactX,
    impactY: r.impactY,
    durationMs: r.durationMs,
    firedAt: now,
    dragonClockMs,
  };

  // Summon Dragon: the firing team forfeits its next turn.
  const skipTurns = cmd.weapon === "dragon_strike" ? { ...s.skipTurns, [turn.team]: s.skipTurns[turn.team] + 1 } : s.skipTurns;
  let base: RoomState = { ...s, castles, stats, lastShot: shot, skipTurns, worldEvent, weatherCooldown, barricadeIntact, arcaneMist };
  const enemy: TeamIdT = otherTeam(turn.team);
  const effects: Effect[] = [];
  if (castles[turn.team].hp <= 0) {
    // Own castle destroyed by dragon retaliation: the enemy wins.
    base = finish(base, now + r.durationMs, enemy, "castle_destroyed");
    const next = bump(base, { rngState: rng.state });
    effects.push(toAll({ type: "SHOT_RESOLVED", shot, state: next, serverTime: now }));
    effects.push({ type: "report_result", result: buildResult(next) });
    return { state: next, changed: true, effects };
  }
  if (castles[enemy].hp <= 0) {
    base = finish(base, now + r.durationMs, turn.team, "castle_destroyed");
    const next = bump(base, { rngState: rng.state });
    effects.push(toAll({ type: "SHOT_RESOLVED", shot, state: next, serverTime: now }));
    effects.push({ type: "report_result", result: buildResult(next) });
    return { state: next, changed: true, effects };
  }
  const t0 = nextTurn(base, rng, now, r.durationMs + SHOT_SETTLE_MS);
  const advanced = advanceAfterTurn(base, turn.number, rng);
  // A Last Stand activated by this shot keeps its full 2 full rounds (don't count the turn that triggered it).
  if (lastStandTeam) advanced.arcaneMist = { ...advanced.arcaneMist, [lastStandTeam]: { activeTurnsLeft: ARCANE_MIST_TURNS, usedCount: 1 } };
  // Effects leaving / arriving get their center-stage showcase before the next turn's clock (and the AI) starts. A dragon
  // that was just hit already left in his retaliation, so he gets no separate departure beat.
  // A hit dragon's retaliation flight plays first (shot lands → retaliation → BETWEEN_EVENTS → next showcase).
  const retaliationMs = dragonHit ? GAME_PACING.DRAGON_RETALIATION_MS : 0;
  const t = delayTurn(t0, retaliationMs + effectShowcaseMs({ worldEvent: base.worldEvent, skyWeather: base.skyWeather, arcaneMist: s.arcaneMist }, advanced));
  const next = bump(base, { ...t, ...advanced, rngState: rng.state });
  effects.push(toAll({ type: "SHOT_RESOLVED", shot, state: next, serverTime: now }));
  return { state: next, changed: true, effects };
}

function onAlarm(s: RoomState, now: number): ReduceResult {
  if (s.phase === "lobby") {
    if (lobbyCleanupDue(s, now)) return { state: s, changed: false, effects: [{ type: "cleanup" }] };
    return { state: s, changed: false, effects: [] };
  }
  if (s.phase === "finished") {
    if (now - (s.finishedAt ?? now) >= CLEANUP_MS) return { state: s, changed: false, effects: [{ type: "cleanup" }] };
    if (!s.resultReported) return { state: s, changed: false, effects: [{ type: "report_result", result: buildResult(s) }] };
    return { state: s, changed: false, effects: [] };
  }
  // playing
  // Hard kill-switch: 5 full minutes without a real human action closes the match even if zombie sockets are still
  // open (frozen iOS Safari tabs) or the AI kept taking turns.
  if (now - s.lastActivityAt >= IDLE_TIMEOUT_MS) return { state: s, changed: false, effects: [{ type: "cleanup" }] };
  if (s.allOfflineSince !== null && now - s.allOfflineSince >= ABANDON_MS) {
    const next = bump(finish(s, now, null, "abandoned"), {});
    return { state: next, changed: true, effects: [toAll(snapshot(next, now, null, "finished")), { type: "report_result", result: buildResult(next) }] };
  }
  const aiAt = aiFireAt(s);
  if (s.turn && aiAt !== null && now >= aiAt && now <= s.turn.endsAt) {
    // The AI's turn: pick a seeded, physics-solved shot and fire it through the exact human SHOOT pipeline.
    const rng = new Rng(s.rngState);
    const shot = chooseAiShot({ ...s, dragonClockMs: dragonClockAt(s, now) }, s.turn.team, s.turn.wind, rng, s.turn.windY);
    return resolveShot(s, s.turn, AI_SHOOTER_ID, shot, now, rng);
  }
  if (s.turn && now >= s.turn.endsAt) {
    const rng = new Rng(s.rngState);
    const t0 = nextTurn(s, rng, now, 0);
    const advanced = advanceAfterTurn(s, s.turn.number, rng);
    const next = bump(s, { ...delayTurn(t0, effectShowcaseMs(s, advanced)), ...advanced, rngState: rng.state });
    return { state: next, changed: true, effects: [toAll(snapshot(next, now, null, "turn_timeout"))] };
  }
  return { state: s, changed: false, effects: [] };
}

/**
 * When the AI fires on its current turn: AI_THINK_MS after the turn starts, and only while at least one human is
 * connected (with everyone offline the AI holds fire; its turn simply times out like any other).
 */
export function aiFireAt(s: RoomState): number | null {
  if (s.phase !== "playing" || !s.turn || !s.aiTeam || s.turn.team !== s.aiTeam) return null;
  if (!s.players.some((p) => p.connected)) return null;
  return s.turn.startedAt + AI_THINK_MS;
}

/** Lobby cleanup deadlines: the idle kill-switch, plus the empty-lobby / all-offline cleanup. */
function lobbyCleanupTimes(s: RoomState): number[] {
  const times = [s.lastActivityAt + IDLE_TIMEOUT_MS];
  if (s.players.length === 0) times.push((s.allOfflineSince ?? s.createdAt) + CLEANUP_MS);
  else if (s.allOfflineSince !== null && !s.players.some((p) => p.connected)) times.push(s.allOfflineSince + CLEANUP_MS);
  return times;
}

function lobbyCleanupDue(s: RoomState, now: number): boolean {
  return lobbyCleanupTimes(s).some((t) => now >= t);
}

/** When the Durable Object should next wake up (null = no alarm needed). */
export function nextAlarmAt(s: RoomState, now: number): number | null {
  if (s.phase === "lobby") return Math.min(...lobbyCleanupTimes(s));
  if (s.phase === "finished") {
    const cleanup = (s.finishedAt ?? now) + CLEANUP_MS;
    return s.resultReported ? cleanup : Math.min(cleanup, now + RESULT_RETRY_MS);
  }
  const times: number[] = [s.lastActivityAt + IDLE_TIMEOUT_MS];
  if (s.turn) times.push(s.turn.endsAt);
  const aiAt = aiFireAt(s);
  if (aiAt !== null) times.push(aiAt);
  if (s.allOfflineSince !== null) times.push(s.allOfflineSince + ABANDON_MS);
  return Math.min(...times);
}

/** Generic game_results row for /api/games/results (score = damage dealt). */
export function buildResult(s: RoomState): GameResult {
  const startedAt = s.startedAt ?? s.createdAt;
  const finishedAt = s.finishedAt ?? startedAt;
  const a = roster(s, "A").length;
  const b = roster(s, "B").length;
  return {
    matchId: s.matchId ?? "00000000-0000-4000-8000-000000000000",
    gameSlug: GAME_SLUG,
    payload: {
      players: s.players.map((p) => ({ userId: p.userId, name: p.name, team: p.team, won: s.winner === p.team, score: s.stats[p.userId]?.damage ?? 0 })),
      roomId: s.roomId,
      teamNames: { A: resolveTeamName(s, "A"), B: resolveTeamName(s, "B") },
      mapSeed: s.map.seed,
      mode: s.aiTeam ? (s.aiTeam === "A" ? "AIv" + b : a + "vAI") : a + "v" + b,
      winner: s.winner,
      endReason: s.endReason,
      turns: s.lastShot?.turnNumber ?? s.turn?.number ?? 0,
      durationMs: Math.max(0, finishedAt - startedAt),
      castles: { A: s.castles.A.hp, B: s.castles.B.hp },
      stats: s.stats,
    },
  };
}

/** Invariants that must hold after EVERY transition (checked continuously by the simulation tests). */
/**
 * Invariants across ONE transition (prev -> next), for the DST simulation: the match wind never changes mid-match, a
 * global effect never restarts itself or comes straight back after it ended, and effects only count down.
 */
export function checkTransition(prev: RoomState, next: RoomState): string[] {
  const errs: string[] = [];
  const sameMatch = prev.matchId !== null && prev.matchId === next.matchId;
  if (sameMatch && prev.turn && next.turn && (prev.turn.wind !== next.turn.wind || prev.turn.windY !== next.turn.windY)) errs.push("wind changed mid-match");
  if (!sameMatch || prev.phase !== "playing") return errs;
  const a = activeGlobalEffect(prev);
  const b = activeGlobalEffect(next);
  const left = (s: RoomState): number => (s.worldEvent.kind !== "none" ? s.worldEvent.turnsLeft : s.skyWeather.kind !== "clear" ? s.skyWeather.turnsLeft : 0);
  if (a && b && a === b && left(next) > left(prev)) errs.push(b + " restarted back-to-back");
  if (b && b !== a) {
    // A newly arrived effect is never the one that just ended: the one it replaces in this very transition (b !== a
    // here), or, after an empty gap (a hit dragon), the last one recorded.
    if (a === null && prev.weatherCooldown.lastGlobal === b) errs.push(b + " repeated back-to-back");
  }
  if (a && b !== a && next.weatherCooldown.lastGlobal !== a) errs.push(a + " ended without recording lastGlobal");
  return errs;
}

export function checkInvariants(s: RoomState): string[] {
  const errs: string[] = [];
  const ids = new Set(s.players.map((p) => p.userId));
  if (ids.size !== s.players.length) errs.push("duplicate userId");
  if (s.players.length > MAX_PLAYERS) errs.push("too many players");
  for (const t of ["A", "B"] as const) {
    const c = s.castles[t];
    if (c.hp < 0 || c.hp > c.maxHp) errs.push("castle hp out of range " + t);
    if (c.stage !== damageStage(c.hp, c.maxHp)) errs.push("castle stage mismatch " + t);
    const n = roster(s, t).length;
    if (s.teamCursor[t] < -1 || (n > 0 && s.teamCursor[t] >= n)) errs.push("team cursor out of range " + t);
  }
  if (s.players.some((p) => p.userId === AI_SHOOTER_ID)) errs.push("a player uses the reserved AI id");
  if (s.aiTeam && s.stats[AI_SHOOTER_ID]) errs.push("AI has player stats");
  if (s.phase === "lobby") {
    if (s.aiTeam) errs.push("lobby has an AI team");
    if (s.turn) errs.push("lobby has a turn");
    if (s.players.length > 0 && !ids.has(s.ownerId)) errs.push("lobby owner is not a player");
    if (s.players.length === 0 && s.ownerId !== "") errs.push("empty lobby has an owner");
  }
  if (s.phase === "playing") {
    if (!s.turn) errs.push("playing without a turn");
    else if (s.aiTeam && s.turn.team === s.aiTeam) {
      if (s.turn.shooterId !== AI_SHOOTER_ID) errs.push("AI turn without the AI shooter");
      if (s.turn.endsAt <= s.turn.startedAt) errs.push("turn ends before it starts");
    } else {
      const shooter = s.players.find((p) => p.userId === s.turn?.shooterId);
      if (!shooter) errs.push("shooter is not a player");
      else if (shooter.team !== s.turn.team) errs.push("shooter on the wrong team");
      if (s.turn.endsAt <= s.turn.startedAt) errs.push("turn ends before it starts");
    }
    if (s.winner) errs.push("playing with a winner");
    for (const t of ["A", "B"] as const) if (roster(s, t).length < 1 && s.aiTeam !== t) errs.push("playing with an empty team " + t);
    if (s.aiTeam && roster(s, s.aiTeam).length > 0) errs.push("AI team has human players");
    if (s.aiTeam && roster(s, otherTeam(s.aiTeam)).length < 1) errs.push("AI match without a human team");
    if (s.castles.A.hp <= 0 || s.castles.B.hp <= 0) errs.push("playing with a destroyed castle");
    if (!s.matchId) errs.push("playing without matchId");
  }
  if (s.phase === "finished") {
    if (s.turn) errs.push("finished with a turn");
    if (!s.endReason) errs.push("finished without a reason");
    if (s.endReason === "castle_destroyed" && (!s.winner || s.castles[otherTeam(s.winner)].hp !== 0)) errs.push("winner mismatch");
  }
  if (!isValidMapConfig(s.map)) errs.push("map config out of bounds");
  if (s.turn) {
    const w = s.matchConfig.windEnabled ? windVectorForMatch(s.map.seed) : NO_WIND;
    if (s.turn.wind !== w.x || s.turn.windY !== w.y) errs.push("wind does not match the match wind");
    const mph = windToMph(s.turn.wind, s.turn.windY);
    if (s.matchConfig.windEnabled ? mph < MIN_WIND_MPH || mph > MAX_WIND_MPH : mph !== 0) errs.push("wind speed out of range: " + mph + " mph");
    // A turn lasts TURN_MS (a dropped shooter's reconnect grace may only shorten it).
    if (s.turn.endsAt - s.turn.startedAt > TURN_MS) errs.push("turn longer than TURN_MS");
  }
  if (!s.matchConfig.effectsEnabled && s.phase !== "lobby") {
    if (s.worldEvent.kind !== "none") errs.push("effects disabled but world event active");
    if (s.skyWeather.kind !== "clear") errs.push("effects disabled but sky weather active");
    if (s.arcaneMist.A.activeTurnsLeft > 0 || s.arcaneMist.B.activeTurnsLeft > 0) errs.push("effects disabled but arcane mist active");
  }
  if (s.worldEvent.kind !== "none" && (s.worldEvent.turnsLeft < 1 || s.worldEvent.turnsLeft > MAX_EVENT_TURNS)) errs.push(s.worldEvent.kind + " turnsLeft out of range");
  // ONE global effect at a time (Arcane Mist is per-team and may overlap).
  if (s.worldEvent.kind !== "none" && s.skyWeather.kind !== "clear") errs.push("two global effects active: " + activeGlobalEffect(s) + " + " + s.skyWeather.kind);
  if (s.skyWeather.kind !== "clear" && (s.skyWeather.turnsLeft < 1 || s.skyWeather.turnsLeft > MAX_EVENT_TURNS)) errs.push("skyWeather turnsLeft out of range");
  for (const t of ["A", "B"] as const) {
    const m = s.arcaneMist[t];
    if (m.activeTurnsLeft < 0 || m.activeTurnsLeft > ARCANE_MIST_TURNS) errs.push("arcaneMist activeTurnsLeft out of range");
    if (m.usedCount < 0 || m.usedCount > ARCANE_MIST_MAX_USES) errs.push("arcaneMist usedCount out of range");
    if (m.activeTurnsLeft > 0 && m.usedCount < 1) errs.push("arcaneMist active without a use");
  }
  if (s.phase === "lobby" && s.worldEvent.kind !== "none") errs.push("lobby has a world event");
  if (s.phase === "lobby" && s.skyWeather.kind !== "clear") errs.push("lobby has sky weather");
  if (s.skipTurns.A < 0 || s.skipTurns.B < 0) errs.push("negative skipTurns");
  if (s.players.some((p) => p.connected) && s.phase === "playing" && s.allOfflineSince !== null) errs.push("allOfflineSince set while someone is online");
  return errs;
}
