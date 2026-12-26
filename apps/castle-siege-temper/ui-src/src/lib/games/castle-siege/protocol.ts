import { z } from "zod";
import { WEAPON_IDS } from "./weapons";

/**
 * THE wire protocol between browsers and the GameRoom Durable Object. Every inbound frame is validated with these
 * Zod schemas before it reaches the reducer, and every outbound frame is typed by them, so both sides share one
 * definition. Clients send INTENTIONS (commands); the server answers with authoritative EVENTS.
 */

export const GAME_SLUG = "castle-siege" as const;
export const PROTOCOL_VERSION = 1 as const;
export const MAX_PLAYERS = 8;
export const MAX_FRAME_BYTES = 4096;
/** Lobbies and live matches with no real human activity for this long are closed and wiped (zombie-socket safe). */
export const IDLE_TIMEOUT_MS = 5 * 60_000;
export const TEAM_NAME_MAX = 24;

export const CASTLE_HP_MIN = 100;
export const CASTLE_HP_MAX = 1000;
export const CASTLE_HP_STEP = 50;
export const CASTLE_HP_PRESETS: readonly number[] = [100, 200, 300, 500, 1000];
/** Room owner lobby match settings. */
export const MatchConfigSchema = z.object({
  /** false disables all dynamic effects: weather, river vortex, middle dragon, Arcane Mist and the Last-Stand save. */
  effectsEnabled: z.boolean(),
  /** false = wind 0 on every turn. */
  windEnabled: z.boolean(),
  castleMaxHp: z.number().int().min(CASTLE_HP_MIN).max(CASTLE_HP_MAX),
});
export type MatchConfig = z.infer<typeof MatchConfigSchema>;
/** Lobby defaults: weather & hazards on, and one constant 1–15 mph wind for the whole match. */
export const DEFAULT_MATCH_CONFIG: MatchConfig = { effectsEnabled: true, windEnabled: true, castleMaxHp: 300 };
/** Clamp a requested castle HP into 100..1000, snapped to the 50 step. */
export function clampCastleMaxHp(hp: number): number {
  if (!Number.isFinite(hp)) return DEFAULT_MATCH_CONFIG.castleMaxHp;
  const snapped = Math.round(hp / CASTLE_HP_STEP) * CASTLE_HP_STEP;
  return Math.min(CASTLE_HP_MAX, Math.max(CASTLE_HP_MIN, snapped));
}

export const TeamIdSchema = z.enum(["A", "B"]);
export const WeaponIdSchema = z.enum(WEAPON_IDS);
export const RoomPhaseSchema = z.enum(["lobby", "playing", "finished"]);
export const DamageStageSchema = z.enum(["intact", "cracked", "smoking", "burning", "rubble"]);
export const CastlePartSchema = z.enum(["tower", "roof", "core"]);

/** Room ids are short URL-safe slugs (also the Durable Object name). "lobby" is reserved for the global LobbyRoom. */
export const ROOM_ID_RE = /^[a-z0-9][a-z0-9-]{2,39}$/;
export const RoomIdSchema = z.string().regex(ROOM_ID_RE);
export const LOBBY_ROOM_ID = "lobby";

/** Client-generated idempotency key for every state-changing command (retries reuse the same id). */
export const CommandIdSchema = z.string().regex(/^[A-Za-z0-9_-]{8,64}$/);

const finite = z.number().finite();

// ── Authoritative state ──────────────────────────────────────────────────────────────────────────────────────────

const SideConfigSchema = z.object({ plateauY: z.number().int(), inset: z.number().int(), ridge: z.number().int() });
/** Seeded per-match map (independent hill heights + castle spacing + ridges). Clients rebuild the identical world with buildWorld(map). */
export const WorldMapConfigSchema = z.object({ seed: z.number().int().nonnegative(), A: SideConfigSchema, B: SideConfigSchema });

/** River magical tornado/vortex column (see world-map.ts VortexHazard). */
export const VortexHazardSchema = z.object({
  x: finite,
  topY: finite,
  bottomY: finite,
  radius: finite,
  liftAccel: finite,
  pushAccel: finite,
  spin: z.union([z.literal(1), z.literal(-1)]),
  seed: z.number().int().nonnegative(),
});
/** Sky-dancing dragon blocker circle (see world-map.ts DragonBlocker). */
export const DragonBlockerSchema = z.object({
  x: finite,
  y: finite,
  radius: finite,
  /** Patrol sway (absent in older snapshots: the dragon hovers in place). */
  ampX: finite.optional(),
  ampY: finite.optional(),
  freqX: finite.optional(),
  freqY: finite.optional(),
  phaseX: finite.optional(),
  phaseY: finite.optional(),
});
/** Per-turn hazards, deterministic from (map.seed, turn.number). */
export const TurnHazardsSchema = z.object({ vortex: VortexHazardSchema.nullable(), dragon: DragonBlockerSchema.nullable() });

/** Center hazard (tornado or River Dragon), one of the five mutually exclusive global effects, 2–3 full rounds (old snapshots: ≤ 8 turns). */
export const WorldEventSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("none") }),
  z.object({ kind: z.literal("tornado"), turnsLeft: z.number().int().min(1).max(8), vortex: VortexHazardSchema }),
  /** Older snapshots had no dragon duration: default 2 full rounds. */
  z.object({ kind: z.literal("dragon"), turnsLeft: z.number().int().min(1).max(8).default(4), dragon: DragonBlockerSchema }),
]);

/** Sky lightning bubble during Lightning Storm (see world-map.ts LightningBubble). */
export const LightningBubbleSchema = z.object({
  x: finite,
  y: finite,
  radius: finite,
});

/** Sky weather, one of the six mutually exclusive global effects, lasting 2–3 full rounds (old snapshots: ≤ 8 turns). */
export const SkyWeatherSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("clear") }),
  z.object({ kind: z.literal("blood_moon"), turnsLeft: z.number().int().min(1).max(8) }),
  z.object({ kind: z.literal("dark_moon"), turnsLeft: z.number().int().min(1).max(8) }),
  z.object({ kind: z.literal("heavy_storm"), turnsLeft: z.number().int().min(1).max(8) }),
  z.object({ kind: z.literal("lightning_storm"), turnsLeft: z.number().int().min(1).max(8), bubbles: z.array(LightningBubbleSchema) }),
]);
export const GlobalEffectKindSchema = z.enum(["tornado", "dragon", "blood_moon", "dark_moon", "heavy_storm", "lightning_storm"]);

/** Anti-streak weather memory (see world-map.ts WeatherCooldown). Absent in older snapshots: defaults to no cooldown. */
export const WeatherCooldownSchema = z.object({
  tornado: z.number().int().min(0).max(8),
  sky: z.number().int().min(0).max(8),
  lastSky: z.enum(["blood_moon", "dark_moon", "heavy_storm", "lightning_storm"]).nullable(),
  /** The last global effect that ended (never repeats back-to-back). Absent in older snapshots. */
  lastGlobal: GlobalEffectKindSchema.nullable().default(null),
});

/** Per-team comeback Arcane Mist (2 full rounds = 4 turns, max 2 uses per match). */
export const ArcaneMistTeamSchema = z.object({ activeTurnsLeft: z.number().int().min(0).max(4), usedCount: z.number().int().min(0).max(2) });
export const ArcaneMistSchema = z.object({ A: ArcaneMistTeamSchema, B: ArcaneMistTeamSchema });

export const RoomPlayerSchema = z.object({
  userId: z.string().min(1).max(128),
  /** Display name from the Better Auth session (never typed by the client). */
  name: z.string().min(1).max(64),
  team: TeamIdSchema,
  ready: z.boolean(),
  connected: z.boolean(),
  joinedAt: z.number().int(),
});

export const AuthoritativeCastleStateSchema = z.object({
  team: TeamIdSchema,
  hp: z.number().int().min(0),
  maxHp: z.number().int().positive(),
  stage: DamageStageSchema,
});

export const TurnStateSchema = z.object({
  number: z.number().int().positive(),
  team: TeamIdSchema,
  shooterId: z.string(),
  startedAt: z.number().int(),
  endsAt: z.number().int(),
  /** Wind vector x (px/s², + blows east). Constant for the whole match: windVectorForMatch(map.seed) (1–15 mph), or 0 when off. */
  wind: finite,
  /** Wind vector y (px/s², + blows down). Absent in legacy (horizontal-only) snapshots = 0. */
  windY: finite.default(0),
});

export const PlayerStatsSchema = z.object({ shots: z.number().int(), hits: z.number().int(), crits: z.number().int(), damage: z.number().int() });

export const ShotRecordSchema = z.object({
  turnNumber: z.number().int(),
  shooterId: z.string(),
  team: TeamIdSchema,
  weapon: WeaponIdSchema,
  angleDeg: finite,
  power: finite,
  wind: finite,
  /** Vertical wind (px/s², + down); legacy shot records = 0. */
  windY: finite.default(0),
  hitTeam: TeamIdSchema.nullable(),
  hitPart: CastlePartSchema.nullable(),
  miss: z.enum(["ground", "river", "spikes", "offmap", "timeout", "dragon_block", "barricade"]).nullable(),
  /** True when this shot broke a front barricade (0 castle damage). */
  barricadeBroken: z.boolean(),
  /** Team whose barricade this shot broke, else null. */
  barricadeTeam: TeamIdSchema.nullable(),
  /** True when a lethal hit was survived at 1 HP by the guaranteed 1-HP Last-Stand Arcane Mist. */
  lastStandTriggered: z.boolean(),
  /** Team saved by the Last Stand, else null. */
  lastStandTeam: TeamIdSchema.nullable(),
  damage: z.number().int(),
  burn: z.number().int(),
  critical: z.boolean(),
  /** Symmetric 15% proc on a castle hit: "burn" for the Arcane Fireball, "crit" for the other weapons. */
  proc: z.enum(["none", "crit", "burn"]),
  impactX: finite,
  impactY: finite,
  durationMs: z.number().int(),
  firedAt: z.number().int(),
  /** Dragon clock (ms since the match started) at launch: every client replays the patrolling dragon from here. */
  dragonClockMs: z.number().int().nonnegative().optional(),
});

const RoomStateObjectSchema = z.object({
  roomId: z.string(),
  gameSlug: z.literal(GAME_SLUG),
  /** Monotonic; bumps on every persisted change. Clients ignore anything older than what they have. */
  version: z.number().int().nonnegative(),
  phase: RoomPhaseSchema,
  ownerId: z.string(),
  /** This match's seeded map. Re-rolled at START_GAME; a reconnecting client renders the exact same terrain + castles. */
  map: WorldMapConfigSchema,
  players: z.array(RoomPlayerSchema).max(MAX_PLAYERS),
  castles: z.object({ A: AuthoritativeCastleStateSchema, B: AuthoritativeCastleStateSchema }),
  turn: TurnStateSchema.nullable(),
  /** Per-team rotation cursor: index (into that team's join-ordered roster) of the last shooter. */
  teamCursor: z.object({ A: z.number().int(), B: z.number().int() }),
  /** Queued skipped turns per team (each Summon Dragon fired adds 1 to the firing team). */
  skipTurns: z.object({ A: z.number().int().nonnegative(), B: z.number().int().nonnegative() }),
  /** Center hazard: tornado or River Dragon (2–3 full rounds). Never active together with sky weather. */
  worldEvent: WorldEventSchema,
  /** Sky weather: Blood Moon (low gravity), Dark Moon (heavy gravity) or Heavy Storm (air drag), 2–3 full rounds. */
  skyWeather: SkyWeatherSchema,
  /** Cooldowns that stop a tornado or sky weather from repeating back-to-back (optional for older snapshots). */
  weatherCooldown: WeatherCooldownSchema.default({ tornado: 0, sky: 0, lastSky: null, lastGlobal: null }),
  /** Per-team comeback Arcane Mist, tracked independently so both teams can have it at once. */
  arcaneMist: ArcaneMistSchema,
  /** Custom team names set once in the lobby (null = default to the first player on that team). */
  /** 1-hit breakable wooden barricade in front of each castle's Front Tower (true = still standing). */
  barricadeIntact: z.object({ A: z.boolean(), B: z.boolean() }),
  teamNames: z.object({ A: z.string().min(1).max(TEAM_NAME_MAX).nullable(), B: z.string().min(1).max(TEAM_NAME_MAX).nullable() }),
  /** Room owner lobby match settings, applied when the match starts. */
  matchConfig: MatchConfigSchema,
  matchId: z.string().nullable(),
  /** Solo vs AI: the team that had 0 human players at START_GAME (its turns are fired by the server AI), else null. */
  aiTeam: TeamIdSchema.nullable().default(null),
  winner: TeamIdSchema.nullable(),
  endReason: z.enum(["castle_destroyed", "abandoned", "forfeit"]).nullable(),
  stats: z.record(z.string(), PlayerStatsSchema),
  lastShot: ShotRecordSchema.nullable(),
  createdAt: z.number().int(),
  startedAt: z.number().int().nullable(),
  finishedAt: z.number().int().nullable(),
  /** When the last connected player dropped during play (abandon timer), else null. */
  allOfflineSince: z.number().int().nullable(),
  /**
   * Last REAL human interaction (a human connect/reconnect or a valid human command). AIM frames, alarms, turn
   * timeouts and AI shots never touch it. A lobby or live match with no human activity for IDLE_TIMEOUT_MS is closed.
   * Snapshots saved before this field existed fall back to createdAt when parsed (the GameRoom restarts their window at load).
   */
  lastActivityAt: z.number().int().optional(),
  /** PRNG state (wind, first team, matchId) so a hibernated room resumes the identical sequence. */
  rngState: z.number().int().nonnegative(),
  /** Bounded idempotency window of "userId:commandId" keys already applied. */
  recentCommands: z.array(z.string()).max(256),
  /** True once the match result was accepted by /api/games/complete (retried by alarm until then). */
  resultReported: z.boolean(),
});

/** Parsed room state; a snapshot stored before lastActivityAt existed falls back to createdAt (pure parse; GameRoom.load restarts the window). */
export const RoomStateSchema = RoomStateObjectSchema.transform((s): Omit<typeof s, "lastActivityAt"> & { lastActivityAt: number } => ({
  ...s,
  lastActivityAt: s.lastActivityAt ?? s.createdAt,
}));

export type TeamIdT = z.infer<typeof TeamIdSchema>;
export type RoomPhase = z.infer<typeof RoomPhaseSchema>;
export type RoomPlayer = z.infer<typeof RoomPlayerSchema>;
export type AuthoritativeCastleState = z.infer<typeof AuthoritativeCastleStateSchema>;
export type TurnState = z.infer<typeof TurnStateSchema>;
export type PlayerStats = z.infer<typeof PlayerStatsSchema>;
export type ShotRecord = z.infer<typeof ShotRecordSchema>;
export type RoomState = z.infer<typeof RoomStateSchema>;

// ── Client → server ──────────────────────────────────────────────────────────────────────────────────────────────

export const ClientCommandSchema = z.discriminatedUnion("type", [
  /** MUST be the first frame on every (re)connection. The JWT never goes in the URL. */
  z.object({ type: z.literal("AUTH"), token: z.string().min(20).max(4096), protocol: z.literal(PROTOCOL_VERSION).optional() }),
  z.object({ type: z.literal("JOIN_TEAM"), commandId: CommandIdSchema, team: TeamIdSchema }),
  z.object({ type: z.literal("SET_READY"), commandId: CommandIdSchema, ready: z.boolean() }),
  /** Lobby only: set the sender's own team name (trimmed, max 24 chars; empty clears back to the default). */
  z.object({ type: z.literal("set_team_name"), commandId: CommandIdSchema, name: z.string().max(256) }),
  /** Finished only, room owner only: return the same room to the lobby for a rematch. */
  z.object({ type: z.literal("return_to_lobby"), commandId: CommandIdSchema }),
  /** Lobby only, room owner only: update match settings (partial). */
  z.object({
    type: z.literal("set_match_config"),
    commandId: CommandIdSchema,
    config: z.object({ effectsEnabled: z.boolean().optional(), windEnabled: z.boolean().optional(), castleMaxHp: z.number().finite().optional() }),
  }),
  z.object({ type: z.literal("START_GAME"), commandId: CommandIdSchema }),
  /** Live aim drag (throttled ~15 Hz by the client). Never persisted, never acknowledged. */
  z.object({ type: z.literal("AIM"), angleDeg: finite, power: finite, weapon: WeaponIdSchema }),
  z.object({ type: z.literal("SHOOT"), commandId: CommandIdSchema, angleDeg: finite, power: finite, weapon: WeaponIdSchema }),
  z.object({ type: z.literal("LEAVE"), commandId: CommandIdSchema }),
]);
export type ClientCommand = z.infer<typeof ClientCommandSchema>;
export type ClientCommandType = ClientCommand["type"];
export type CommandWithId = Extract<ClientCommand, { commandId: string }>;

// ── Server → client ──────────────────────────────────────────────────────────────────────────────────────────────

export const ErrorCodeSchema = z.enum([
  "UNAUTHORIZED",
  "BAD_FRAME",
  "NOT_IN_ROOM",
  "NOT_OWNER",
  "WRONG_PHASE",
  "NOT_ALL_READY",
  "TEAM_EMPTY",
  "ROOM_FULL",
  "NOT_YOUR_TURN",
  "TURN_EXPIRED",
  "TURN_NOT_STARTED",
  "DRAGON_UNAVAILABLE",
  "RATE_LIMITED",
]);
export type ErrorCode = z.infer<typeof ErrorCodeSchema>;

export const SnapshotReasonSchema = z.enum(["sync", "lobby", "start", "turn_timeout", "player_left", "finished", "duplicate"]);

export const ServerEventSchema = z.discriminatedUnion("type", [
  /** Full authoritative state: sent on (re)connect and after lobby/turn changes. The only thing a reconnecting client needs. */
  z.object({ type: z.literal("STATE_SNAPSHOT"), state: RoomStateSchema, serverTime: z.number().int(), you: z.string().nullable(), reason: SnapshotReasonSchema }),
  z.object({ type: z.literal("PLAYER_AIMING"), userId: z.string(), angleDeg: finite, power: finite, weapon: WeaponIdSchema }),
  /** A resolved shot plus the state AFTER it. Clients animate shot, then apply state. */
  z.object({ type: z.literal("SHOT_RESOLVED"), shot: ShotRecordSchema, state: RoomStateSchema, serverTime: z.number().int() }),
  z.object({ type: z.literal("PLAYER_STATUS"), userId: z.string(), connected: z.boolean(), version: z.number().int() }),
  /** Sent only to the sender of a command with a commandId once it is applied (or recognized as a duplicate). */
  z.object({ type: z.literal("ACK"), commandId: CommandIdSchema, version: z.number().int() }),
  z.object({ type: z.literal("ERROR"), code: ErrorCodeSchema, message: z.string(), commandId: CommandIdSchema.optional() }),
]);
export type ServerEvent = z.infer<typeof ServerEventSchema>;
export type ServerEventType = ServerEvent["type"];

/** Parses one raw inbound frame (size-capped). Returns null for anything malformed. */
export function parseClientFrame(raw: string | ArrayBuffer): ClientCommand | null {
  if (typeof raw !== "string") return null;
  if (raw.length > MAX_FRAME_BYTES) return null;
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    return null;
  }
  const r = ClientCommandSchema.safeParse(v);
  return r.success ? r.data : null;
}

export function parseServerFrame(raw: string): ServerEvent | null {
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    return null;
  }
  const r = ServerEventSchema.safeParse(v);
  return r.success ? r.data : null;
}

// ── Lobby (global open-room list) ────────────────────────────────────────────────────────────────────────────────

export const LobbyRoomSummarySchema = z.object({
  roomId: z.string(),
  phase: RoomPhaseSchema,
  ownerName: z.string(),
  playerCount: z.number().int().min(0).max(MAX_PLAYERS),
  readyCount: z.number().int().min(0).max(MAX_PLAYERS),
  updatedAt: z.number().int(),
});
export type LobbyRoomSummary = z.infer<typeof LobbyRoomSummarySchema>;

export const LobbyEventSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("LOBBY_ROOMS"), rooms: z.array(LobbyRoomSummarySchema), serverTime: z.number().int() }),
  z.object({ type: z.literal("ERROR"), code: ErrorCodeSchema, message: z.string() }),
]);
export type LobbyEvent = z.infer<typeof LobbyEventSchema>;

/**
 * Display name of a team: the custom lobby name if set, else the first (join-ordered) player on that team,
 * else "AI" for the solo-vs-AI team, else "Team A" / "Team B" when the team has no players.
 */
export function resolveTeamName(state: Pick<RoomState, "teamNames" | "players"> & { readonly aiTeam?: TeamIdT | null }, team: TeamIdT): string {
  const custom = state.teamNames[team];
  if (custom) return custom;
  const first = state.players.find((p) => p.team === team);
  if (first) return first.name;
  return state.aiTeam === team ? "AI" : "Team " + team;
}
