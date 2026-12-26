// The ONE transport file that differs from the playground: the same exports as src/lib/games/ws-client.ts, but it talks
// to temper-gateway (/apps/castle-siege/ws/<Record>/<id>) instead of the PartyKit worker, and translates both ways:
//   Temper GameRoom / Lobby snapshots  ->  the UI's ServerEvent / LobbyEvent (RoomState, SHOT_RESOLVED, ...)
//   the UI's ClientCommand             ->  Temper moves (MOVE frames; commandId is the Idempotency-Key)
// Everything else in the UI is the playground's code, copied verbatim.
import { AI_SHOOTER_ID } from "@/lib/games/castle-siege/ai";
import { Rng } from "@/lib/games/castle-siege/clock";
import { damageStage, makeDragonBlocker, makeLightningBubbles, makeVortex, mapFromSeed, type GlobalEffectKind, type SkyWeatherKind } from "@/lib/games/castle-siege/world-map";
import {
  ErrorCodeSchema, LobbyEventSchema, ServerEventSchema,
  type ClientCommand, type ErrorCode, type LobbyEvent, type LobbyRoomSummary, type RoomState, type ServerEvent, type ShotRecord, type TeamIdT,
} from "@/lib/games/castle-siege/protocol";
import type { WeaponId } from "@/lib/games/castle-siege/weapons";

export type ConnectionStatus = "connecting" | "authenticating" | "live" | "reconnecting" | "closed";
export const CLOSE_UNAUTHORIZED = 4401;
export const CLOSE_REPLACED = 4409;
export const CLOSE_ROOM_GONE = 4410;
export const AIM_THROTTLE_MS = 40;
const TERMINAL_CLOSE_CODES = new Set([CLOSE_UNAUTHORIZED, CLOSE_REPLACED, CLOSE_ROOM_GONE]);
export class TokenError extends Error {
  constructor(readonly status: number) {
    super("token " + status);
  }
}

const APP = "castle-siege";
const TOKEN_KEY = "cs-temper-token";
const NAME_KEY = "cs-temper-name";
export const PLAYER_NAME_MAX = 24;

type Json = null | boolean | number | string | Json[] | { [k: string]: Json };
type Fields = Record<string, Json>;

export function getSavedPlayerName(): string {
  if (typeof localStorage === "undefined") return "";
  return (localStorage.getItem(NAME_KEY) ?? "").trim().slice(0, PLAYER_NAME_MAX);
}

export function setSavedPlayerName(name: string): string {
  const trimmed = name.trim().slice(0, PLAYER_NAME_MAX);
  if (typeof localStorage !== "undefined") {
    if (trimmed) localStorage.setItem(NAME_KEY, trimmed);
    else localStorage.removeItem(NAME_KEY);
  }
  return trimmed;
}

/** A guest credential from the gateway, kept in localStorage so a refresh is the same player. */
export async function fetchGameToken(): Promise<{ token: string; subject: string }> {
  const previous = typeof localStorage !== "undefined" ? localStorage.getItem(TOKEN_KEY) : null;
  const res = await fetch("/apps/" + APP + "/auth/guest", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(previous ? { previous } : {}) });
  if (!res.ok) throw new TokenError(res.status);
  const body = (await res.json()) as { token?: unknown; subject?: unknown };
  if (typeof body.token !== "string" || typeof body.subject !== "string") throw new TokenError(500);
  localStorage.setItem(TOKEN_KEY, body.token);
  return { token: body.token, subject: body.subject };
}

function displayName(subject: string): string {
  const saved = getSavedPlayerName();
  if (saved) return saved;
  const name = "Guest " + subject.slice(-4).toUpperCase();
  localStorage.setItem(NAME_KEY, name);
  return name;
}

// ───────────── Temper values -> UI values ─────────────

const str = (v: Json | undefined): string => (typeof v === "string" ? v : "");
const num = (v: Json | undefined): number => (typeof v === "number" ? v : 0);
const bool = (v: Json | undefined): boolean => v === true;
/** Opt[T]: Temper writes Some(x) as x and None as null/absent (also accepts {"Some": x}). */
const opt = (v: Json | undefined): Json | null => (v && typeof v === "object" && !Array.isArray(v) && "Some" in v ? (v.Some ?? null) : v === undefined || (typeof v === "object" && v !== null && !Array.isArray(v) && "None" in v) ? null : v);
const team = (v: Json | undefined): TeamIdT => (str(v) === "TeamB" ? "B" : "A");
const optTeam = (v: Json | undefined): TeamIdT | null => { const o = opt(v); return o === null ? null : team(o); };
/** User -> T maps arrive as [[key, value], ...]. */
const entries = (v: Json | undefined): [string, Json][] => (Array.isArray(v) ? v.filter((e): e is [string, Json] => Array.isArray(e) && typeof e[0] === "string").map((e) => [e[0] as string, e[1] as Json]) : []);
const mapOf = (v: Json | undefined): Map<string, Json> => new Map(entries(v));
/** Shooter = Human(User) | Bot | NoShooter. */
function shooter(v: Json | undefined): string {
  if (typeof v === "string") return v === "Bot" ? AI_SHOOTER_ID : "";
  if (v && typeof v === "object" && !Array.isArray(v)) {
    if (typeof v.Human === "string") return v.Human;
    if (v.tag === "Human" && typeof v.value === "string") return v.value;
  }
  return "";
}
const WEAPONS: Record<string, WeaponId> = { BallistaArrow: "ballista_arrow", CatapultBoulder: "catapult_boulder", ArcaneFireball: "arcane_fireball", DragonStrike: "dragon_strike" };
const WEAPON_NAMES: Record<WeaponId, string> = { ballista_arrow: "BallistaArrow", catapult_boulder: "CatapultBoulder", arcane_fireball: "ArcaneFireball", dragon_strike: "DragonStrike" };
const MISS: Record<string, ShotRecord["miss"]> = { NoMiss: null, MissGround: "ground", MissRiver: "river", MissSpikes: "spikes", MissOffmap: "offmap", MissTimeout: "timeout", MissDragonBlock: "dragon_block", MissBarricade: "barricade" };
const PART: Record<string, ShotRecord["hitPart"]> = { NoPart: null, Tower: "tower", Roof: "roof", Core: "core" };
const PROC: Record<string, ShotRecord["proc"]> = { NoProc: "none", CritProc: "crit", BurnProc: "burn" };
const SKY: Record<string, SkyWeatherKind> = { BloodMoon: "blood_moon", DarkMoon: "dark_moon", HeavyStorm: "heavy_storm", LightningStorm: "lightning_storm" };
const GLOBAL: Record<string, GlobalEffectKind> = { Tornado: "tornado", RiverDragon: "dragon", ...SKY };
const END: Record<string, RoomState["endReason"]> = { NotEnded: null, CastleDestroyed: "castle_destroyed", Abandoned: "abandoned", Forfeit: "forfeit" };

function shotOf(f: Fields): ShotRecord | null {
  if (!bool(f.has_shot)) return null;
  const barricadeTeam = optTeam(f.shot_barricade_team);
  const lastStandTeam = optTeam(f.shot_last_stand_team);
  return {
    turnNumber: num(f.shot_turn), shooterId: shooter(f.shot_shooter), team: team(f.shot_team), weapon: WEAPONS[str(f.shot_weapon)] ?? "ballista_arrow",
    angleDeg: num(f.shot_angle) / 1000, power: num(f.shot_power) / 1000, wind: num(f.wind_x) / 1000, windY: num(f.wind_y) / 1000,
    hitTeam: optTeam(f.shot_hit_team), hitPart: PART[str(f.shot_hit_part)] ?? null, miss: MISS[str(f.shot_miss)] ?? null,
    barricadeBroken: barricadeTeam !== null, barricadeTeam, lastStandTriggered: lastStandTeam !== null, lastStandTeam,
    damage: num(f.shot_damage), burn: 0, critical: bool(f.shot_critical), proc: PROC[str(f.shot_proc)] ?? "none",
    impactX: num(f.shot_impact_x) / 1000, impactY: num(f.shot_impact_y) / 1000, durationMs: num(f.shot_duration), firedAt: num(f.shot_fired_at),
    dragonClockMs: Math.max(0, num(f.shot_dragon_clock)),
  };
}

/** A Temper GameRoom row as the UI's RoomState (version = the record's log position). */
export function toRoomState(roomId: string, version: number, f: Fields): RoomState {
  const status = str(f.status);
  const phase: RoomState["phase"] = status === "Lobby" ? "lobby" : status === "Finished" || status === "Closed" ? "finished" : "playing";
  const names = mapOf(f.p_name), teams = mapOf(f.p_team), ready = mapOf(f.p_ready), online = mapOf(f.p_online), joined = mapOf(f.p_joined);
  const players = [...names.keys()]
    .map((id) => ({ userId: id, name: str(names.get(id)) || "Player", team: team(teams.get(id)), ready: bool(ready.get(id)), connected: bool(online.get(id)), joinedAt: num(joined.get(id)) }))
    .sort((a, b) => a.joinedAt - b.joinedAt);
  const maxHp = Math.max(1, num(f.max_hp));
  const castle = (t: TeamIdT, hp: number) => ({ team: t, hp: Math.max(0, hp), maxHp, stage: damageStage(Math.max(0, hp), maxHp) });
  const effect = str(f.effect), turnsLeft = Math.min(8, num(f.effect_turns)), seed = num(f.effect_seed);
  const worldEvent: RoomState["worldEvent"] =
    effect === "Tornado" && turnsLeft > 0 ? { kind: "tornado", turnsLeft, vortex: makeVortex(new Rng(seed)) }
    : effect === "RiverDragon" && turnsLeft > 0 ? { kind: "dragon", turnsLeft, dragon: makeDragonBlocker(new Rng(seed)) }
    : { kind: "none" };
  const map = mapFromSeed(num(f.map_seed));
  const sky = SKY[effect];
  const skyWeather: RoomState["skyWeather"] =
    effect === "LightningStorm" && turnsLeft > 0
      ? { kind: "lightning_storm", turnsLeft, bubbles: makeLightningBubbles(new Rng(seed), map) }
      : sky && sky !== "lightning_storm" && turnsLeft > 0
        ? { kind: sky, turnsLeft }
        : { kind: "clear" };
  const stats: RoomState["stats"] = {};
  const sh = mapOf(f.s_shots), hi = mapOf(f.s_hits), cr = mapOf(f.s_crits), dm = mapOf(f.s_damage);
  for (const id of sh.keys()) stats[id] = { shots: num(sh.get(id)), hits: num(hi.get(id)), crits: num(cr.get(id)), damage: num(dm.get(id)) };
  const turnNo = num(f.turn_no);
  const offline = opt(f.offline_since);
  return {
    roomId, gameSlug: "castle-siege", version, phase, ownerId: str(opt(f.owner) ?? ""), map, players,
    castles: { A: castle("A", num(f.hp_a)), B: castle("B", num(f.hp_b)) },
    turn: phase === "playing" && turnNo >= 1 ? { number: turnNo, team: team(f.turn_team), shooterId: shooter(f.shooter), startedAt: num(f.turn_starts_at), endsAt: num(f.turn_ends_at), wind: num(f.wind_x) / 1000, windY: num(f.wind_y) / 1000 } : null,
    teamCursor: { A: num(f.cursor_a), B: num(f.cursor_b) }, skipTurns: { A: Math.max(0, num(f.skip_a)), B: Math.max(0, num(f.skip_b)) },
    worldEvent, skyWeather,
    weatherCooldown: { tornado: Math.min(8, num(f.tornado_cd)), sky: Math.min(8, num(f.sky_cd)), lastSky: SKY[str(f.last_sky)] ?? null, lastGlobal: GLOBAL[str(f.last_global)] ?? null },
    arcaneMist: { A: { activeTurnsLeft: num(f.mist_a_left), usedCount: num(f.mist_a_used) }, B: { activeTurnsLeft: num(f.mist_b_left), usedCount: num(f.mist_b_used) } },
    barricadeIntact: { A: bool(f.barricade_a), B: bool(f.barricade_b) },
    teamNames: { A: str(f.team_name_a) || null, B: str(f.team_name_b) || null },
    matchConfig: { effectsEnabled: bool(f.effects_enabled), windEnabled: bool(f.wind_enabled), castleMaxHp: num(f.castle_max_hp) },
    matchId: str(f.match_id) || null, aiTeam: optTeam(f.ai_team), winner: optTeam(f.winner), endReason: END[str(f.end_reason)] ?? null,
    stats, lastShot: shotOf(f), createdAt: num(f.created), startedAt: phase === "lobby" ? null : num(f.started_at), finishedAt: phase === "finished" ? num(f.finished_at) : null,
    allOfflineSince: typeof offline === "number" ? offline : null, lastActivityAt: num(f.last_activity), rngState: Math.max(0, num(f.rng_state)), recentCommands: [], resultReported: false,
  };
}

function toLobbyRooms(f: Fields): LobbyRoomSummary[] {
  const phase = mapOf(f.room_phase), owner = mapOf(f.room_owner), players = mapOf(f.room_players), ready = mapOf(f.room_ready), updated = mapOf(f.room_updated);
  const P: Record<string, LobbyRoomSummary["phase"]> = { PhaseLobby: "lobby", PhasePlaying: "playing", PhaseFinished: "finished" };
  return [...phase.keys()].map((id) => ({ roomId: id, phase: P[str(phase.get(id))] ?? "lobby", ownerName: str(owner.get(id)) || "Player", playerCount: Math.min(8, num(players.get(id))), readyCount: Math.min(8, num(ready.get(id))), updatedAt: num(updated.get(id)) }));
}

/** A UI command as a Temper move. */
export function toMove(c: Exclude<ClientCommand, { type: "AUTH" | "AIM" }>): { move: string; input: Record<string, Json> } {
  const t = (x: TeamIdT): string => (x === "A" ? "TeamA" : "TeamB");
  switch (c.type) {
    case "JOIN_TEAM": return { move: "join_team", input: { team: t(c.team) } };
    case "SET_READY": return { move: "set_ready", input: { ready: c.ready } };
    // Trimmed here and capped by the gateway at 24 characters (the old reducer trimmed and refused > 24).
    case "set_team_name": return { move: "set_team_name", input: { name: c.name.trim() } };
    case "return_to_lobby": return { move: "return_to_lobby", input: {} };
    case "set_match_config": {
      // Opt[...] inputs: Some(x) is written x, None is the key left out.
      const input: Record<string, Json> = {};
      if (c.config.effectsEnabled !== undefined) input.effects_enabled = c.config.effectsEnabled;
      if (c.config.windEnabled !== undefined) input.wind_enabled = c.config.windEnabled;
      if (c.config.castleMaxHp !== undefined) input.castle_max_hp = Math.round(c.config.castleMaxHp);
      return { move: "set_match_config", input };
    }
    case "START_GAME": return { move: "start_game", input: {} };
    case "SHOOT": return { move: "shoot", input: { weapon: WEAPON_NAMES[c.weapon], angle_milli: Math.round(c.angleDeg * 1000), power_milli: Math.round(c.power * 1000) } };
    case "LEAVE": return { move: "leave", input: {} };
  }
}

/** Temper refusals ({"code":"guard"|"wrong_status"|..., "words"?, "refused_by"}) as the UI's error codes. */
function errorOf(error: Json, status: number): { code: ErrorCode; message: string } {
  const o = error && typeof error === "object" && !Array.isArray(error) ? error : null;
  const all = JSON.stringify(error);
  const named = ErrorCodeSchema.options.find((c) => all.includes(c));
  const code: ErrorCode = named ?? (o && o.code === "wrong_status" ? "WRONG_PHASE" : status === 401 || status === 403 ? "UNAUTHORIZED" : "BAD_FRAME");
  const words = o ? str(o.words) || str(o.code) : str(error);
  return { code, message: words || "Refused (" + status + ")" };
}

// ───────────── the connection ─────────────

type EventFor<K extends "game" | "lobby"> = K extends "game" ? ServerEvent : LobbyEvent;
type Outgoing = Exclude<ClientCommand, { type: "AUTH" | "AIM" }>;
type OutgoingInput = Outgoing extends infer C ? (C extends Outgoing ? Omit<C, "commandId"> : never) : never;

export type GameConnectionOptions<K extends "game" | "lobby"> = {
  kind: K;
  /** ignored: the gateway is the page's own origin */
  host: string;
  roomId?: string;
  onEvent: (event: EventFor<K>) => void;
  onStatus?: (status: ConnectionStatus) => void;
};

type Frame =
  | { type: "HELLO"; subject: string; serverTime: number }
  | { type: "SNAPSHOT"; record: string; id: string; position: number; data: { fields?: Fields } | null; serverTime: number; reason: string }
  | { type: "ACK"; commandId: string; position: number; playerId?: string }
  | { type: "ERROR"; commandId?: string | null; status: number; error: Json }
  | { type: "EPHEMERAL"; channel: string; from: string; data: Json }
  | { type: "PONG"; serverTime: number };

export class GameConnection<K extends "game" | "lobby"> {
  readonly roomId: string;
  private ws: WebSocket | null = null;
  private status: ConnectionStatus = "connecting";
  private closedByUser = false;
  private retry = 0;
  private subject = "";
  private you: string | null = null;
  private lastEmittedYou: string | null = null;
  private position = -1;
  private last: RoomState | null = null;
  private lastShotKey = "";
  private lastAimAt = Number.NEGATIVE_INFINITY;
  private lastAimWeapon: string | null = null;
  private joining = false;
  private joinCommandId: string | null = null;
  private joinedName: string | null = null;
  private joinCommitPos = -1;
  private lastHealConnectAt = 0;
  private readonly pending = new Map<string, { move: string; input: Record<string, Json> }>();
  /** players before my join/open_room, to tell which new row is me */
  private before: Set<string> | null = null;

  constructor(private readonly opts: GameConnectionOptions<K>) {
    this.roomId = opts.kind === "lobby" ? "global" : (opts.roomId ?? "");
    void this.open();
    if (typeof window !== "undefined") window.addEventListener("pagehide", () => this.close());
  }

  get currentStatus(): ConnectionStatus { return this.status; }
  get pendingCount(): number { return this.pending.size; }

  send(command: OutgoingInput): string {
    const commandId = crypto.randomUUID().replace(/-/g, "");
    const mv = toMove({ ...command, commandId } as Outgoing);
    this.pending.set(commandId, mv);
    this.raw({ type: "MOVE", commandId, move: mv.move, input: mv.input });
    return commandId;
  }

  setPlayerName(name: string): string | null {
    const trimmed = setSavedPlayerName(name);
    if (!trimmed) return null;
    const commandId = crypto.randomUUID().replace(/-/g, "");
    this.raw({ type: "MOVE", commandId, move: "set_player_name", input: { name: trimmed } });
    return commandId;
  }

  aim(angleDeg: number, power: number, weapon: WeaponId): boolean {
    const now = Date.now();
    const changed = this.lastAimWeapon !== weapon;
    if (this.status !== "live" || (!changed && now - this.lastAimAt < AIM_THROTTLE_MS)) return false;
    this.lastAimWeapon = weapon;
    this.lastAimAt = now;
    this.raw({ type: "EPHEMERAL", channel: "AIM", data: { angleDeg, power, weapon } });
    return true;
  }

  close(): void {
    this.closedByUser = true;
    this.setStatus("closed");
    this.ws?.close(1000, "bye");
  }

  private raw(frame: Record<string, Json>): void {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(frame));
  }

  private setStatus(s: ConnectionStatus): void {
    if (this.status === s) return;
    this.status = s;
    this.opts.onStatus?.(s);
  }

  private async open(): Promise<void> {
    this.setStatus(this.retry === 0 ? "authenticating" : "reconnecting");
    let token: string;
    try {
      const t = await fetchGameToken();
      token = t.token;
      this.subject = t.subject;
      const saved = localStorage.getItem("cs-temper-you:" + this.subject + ":" + this.roomId);
      if (saved) this.you = saved;
    } catch (e) {
      if (e instanceof TokenError && (e.status === 401 || e.status === 403)) return this.setStatus("closed");
      return this.reconnectLater();
    }
    if (this.closedByUser) return;
    const record = this.opts.kind === "lobby" ? "Lobby" : "GameRoom";
    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    const since = this.position >= 0 ? "&lastPosition=" + this.position : "";
    const ws = new WebSocket(proto + "//" + location.host + "/apps/" + APP + "/ws/" + record + "/" + encodeURIComponent(this.roomId) + "?token=" + encodeURIComponent(token) + since);
    this.ws = ws;
    ws.onmessage = (ev) => { if (typeof ev.data === "string") this.onFrame(ev.data); };
    ws.onclose = (ev) => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.joining = false;
      this.joinCommandId = null;
      this.before = null;
      this.joinedName = null;
      this.joinCommitPos = -1;
      // 4409 (opened elsewhere), 4410 (room closed) and 4401 are terminal, as in the old client.
      if (this.closedByUser || TERMINAL_CLOSE_CODES.has(ev.code)) this.setStatus("closed");
      else this.reconnectLater();
    };
  }

  private reconnectLater(): void {
    this.setStatus("reconnecting");
    const delay = Math.min(8000, 400 * 2 ** this.retry++);
    setTimeout(() => { if (!this.closedByUser) void this.open(); }, delay);
  }

  private emit(e: unknown): void {
    const r = this.opts.kind === "lobby" ? LobbyEventSchema.safeParse(e) : ServerEventSchema.safeParse(e);
    if (r.success) this.opts.onEvent(r.data as EventFor<K>);
    else console.warn("castle-siege: dropped an event the UI schema refused", r.error.issues.slice(0, 3));
  }

  private onFrame(text: string): void {
    let f: Frame;
    try { f = JSON.parse(text) as Frame; } catch { return; }
    switch (f.type) {
      case "SNAPSHOT": return this.onSnapshot(f);
      case "ACK": {
        this.pending.delete(f.commandId);
        const isJoinAck = f.commandId === this.joinCommandId;
        if (isJoinAck) {
          this.joinCommitPos = f.position;
          this.joinCommandId = null;
        }
        if (typeof f.playerId === "string" && f.playerId && (isJoinAck || !this.you)) {
          this.rememberYou(f.playerId);
          if (this.last && this.last.players.some((p) => p.userId === this.you)) {
            this.joinCommitPos = -1;
            if (this.lastEmittedYou !== this.you) {
              this.lastEmittedYou = this.you;
              this.emit({ type: "STATE_SNAPSHOT", state: this.last, serverTime: Date.now(), you: this.you, reason: "sync" });
            }
          }
        }
        return this.emit({ type: "ACK", commandId: f.commandId, version: f.position });
      }
      case "ERROR": {
        if (f.commandId) this.pending.delete(f.commandId);
        if ((this.joining && !f.commandId) || (f.commandId != null && f.commandId === this.joinCommandId)) {
          this.joining = false;
          this.joinCommandId = null;
          this.before = null;
          this.joinedName = null;
          this.joinCommitPos = -1;
        }
        const { code, message } = errorOf(f.error, f.status);
        return this.emit(this.opts.kind === "lobby" ? { type: "ERROR", code, message } : { type: "ERROR", code, message, ...(f.commandId ? { commandId: f.commandId } : {}) });
      }
      case "EPHEMERAL": {
        if (f.channel !== "AIM" || this.opts.kind !== "game" || !f.data || typeof f.data !== "object" || Array.isArray(f.data)) return;
        // The aim belongs to whoever shoots now (only the shooter streams aim).
        const shooterId = this.last?.turn?.shooterId;
        if (!shooterId || shooterId === this.you) return;
        return this.emit({ type: "PLAYER_AIMING", userId: shooterId, angleDeg: f.data.angleDeg, power: f.data.power, weapon: f.data.weapon });
      }
      default: return;
    }
  }

  private onSnapshot(f: Extract<Frame, { type: "SNAPSHOT" }>): void {
    this.retry = 0;
    if (this.status !== "live") this.setStatus("live");
    if (f.position < this.position && f.reason === "commit") return;
    this.position = f.position;
    const fields = f.data?.fields ?? null;
    if (this.opts.kind === "lobby") {
      return this.emit({ type: "LOBBY_ROOMS", rooms: fields ? toLobbyRooms(fields) : [], serverTime: f.serverTime });
    }
    if (!fields) {
      // The room does not exist yet: whoever opens its URL first creates it (the lobby only picks the code).
      if (!this.joining && !(this.joinCommitPos >= 0 && f.position < this.joinCommitPos)) {
        this.joining = true;
        this.before = new Set();
        const name = displayName(this.subject);
        this.joinedName = name;
        this.joinCommandId = this.sendRaw("open_room", { name, lobby: "global", board: "global" });
      }
      return;
    }
    const state = toRoomState(this.roomId, f.position, fields);
    this.identify(state, fields);
    const inRoom = Boolean(this.you && state.players.some((p) => p.userId === this.you));
    if (inRoom) {
      this.joinCommitPos = -1;
    }
    const awaitingJoinCommit = this.joinCommitPos >= 0 && f.position < this.joinCommitPos;
    if (state.phase === "lobby" && !inRoom && !awaitingJoinCommit) {
      // If we briefly disconnected in the lobby, Temper's disconnect_apply removed our row from p_team/p_name.
      // Clear any stale cached id and immediately re-join so we don't become a silent spectator.
      this.joinCommitPos = -1;
      if (this.you) {
        this.you = null;
        if (typeof localStorage !== "undefined") localStorage.removeItem("cs-temper-you:" + this.subject + ":" + this.roomId);
      }
      if (!this.joining && state.players.length < 8) {
        this.joining = true;
        this.before = new Set(state.players.map((p) => p.userId));
        const name = displayName(this.subject);
        this.joinedName = name;
        this.joinCommandId = this.sendRaw("join", { name });
      }
    } else if (state.phase === "playing" && inRoom) {
      // Self-heal if a race left this live socket marked offline in Temper (which skips us in team shooter rotation).
      const me = state.players.find((p) => p.userId === this.you);
      if (me && !me.connected && Date.now() - this.lastHealConnectAt > 2500) {
        this.lastHealConnectAt = Date.now();
        this.sendRaw("connect", {});
      }
    }
    const shot = state.lastShot;
    const shotKey = shot ? shot.turnNumber + ":" + shot.firedAt : "";
    const fresh = f.reason !== "commit";
    if (!fresh && shot && shotKey !== this.lastShotKey && this.last !== null) {
      this.lastShotKey = shotKey;
      this.last = state;
      this.lastEmittedYou = this.you;
      return this.emit({ type: "SHOT_RESOLVED", shot, state, serverTime: f.serverTime });
    }
    this.lastShotKey = shotKey;
    // Beats that change nothing the UI shows (Temper's downtime statuses) are not re-sent: that would cut animations.
    if (!fresh && this.last && sameView(this.last, state) && this.lastEmittedYou === this.you) { this.last = state; return; }
    this.last = state;
    this.lastEmittedYou = this.you;
    this.emit({ type: "STATE_SNAPSHOT", state, serverTime: f.serverTime, you: this.you, reason: fresh ? "sync" : state.phase === "lobby" ? "lobby" : "start" });
  }

  private sendRaw(move: string, input: Record<string, Json>): string {
    const commandId = crypto.randomUUID().replace(/-/g, "");
    this.raw({ type: "MOVE", commandId, move, input });
    return commandId;
  }

  private rememberYou(mine: string): void {
    this.you = mine;
    this.joining = false;
    this.before = null;
    this.joinedName = null;
    if (typeof localStorage !== "undefined") localStorage.setItem("cs-temper-you:" + this.subject + ":" + this.roomId, mine);
  }

  /** Temper ids people by a keyed digest the client cannot compute: I am the owner I created, or the row my join added. */
  private identify(state: RoomState, f: Fields): void {
    if (this.you && state.players.some((p) => p.userId === this.you)) {
      this.joining = false;
      this.before = null;
      this.joinedName = null;
      return;
    }
    if (!this.before) return;
    const added = state.players.filter((p) => !this.before!.has(p.userId));
    const owner = str(opt(f.owner) ?? "");
    let mine: string | null = null;
    if (this.before.size === 0 && owner) {
      mine = owner;
    } else if (added.length === 1) {
      mine = added[0]!.userId;
    } else if (added.length > 1 && this.joinedName) {
      const byName = added.filter((p) => p.name === this.joinedName);
      if (byName.length === 1) mine = byName[0]!.userId;
    }
    if (!mine) return;
    this.rememberYou(mine);
  }
}

function sameView(a: RoomState, b: RoomState): boolean {
  return JSON.stringify({ ...a, version: 0 }) === JSON.stringify({ ...b, version: 0 });
}
