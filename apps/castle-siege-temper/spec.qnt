// ═══════════════════════════════════════════════════════════════════════════════════════════════════════════════════════
// Castle Siege on Temper: the whole multiplayer game server as one verified state machine.
//
// WHAT IS QUINT? Quint is a small, strongly typed specification language (think "TypeScript for state machines"). You
// describe the STATE (records with typed fields) and every legal TRANSITION ("move") as pure functions:
//     <move>_guard(state, input, ctx) -> bool              may this move happen right now? (require(condition, "why"))
//     <move>_apply(state, input, ctx) -> { next, follow }  the next state + follow-ons (timers, messages, module calls)
// Nothing here performs I/O. Temper's kernel runs these functions on every request, timer and message, and Temper's
// admission program PROVES the rules at the bottom of each module (invariants) over every reachable state before the
// app is allowed to deploy. A spec that breaks a rule is refused with a counterexample trace.
//
// HOW TEMPER RUNS IT: every record is an ACTOR. GameRoom('abc123') is one actor, Lobby('global') another,
// Leaderboard('global') a third. An actor handles ONE move at a time (single writer, like a Cloudflare Durable Object),
// commits it atomically to its own append-only log at a monotonic position, then runs its follow-ons:
//   ArmTimer / status_timers  millisecond timers owned by the actor, armed and cancelled atomically with the commit
//   SendToRecord              an exactly-once message to another actor (GameRoom to the Lobby directory / Leaderboard)
//   RunModule                 a pure Rust-to-WASM function (physics, AI, weather dice) whose answer becomes the next move
//
// Every number is an integer: Temper has no floats, so angles, power and wind are fixed point (1/1000 units) and the
// WASM engine does the ballistics in fixed point too, which also lets Verus prove it never overflows.
//
// The marked "temper:generated" parts are written by Temper's generator (tools/admit.sh runs it): never edit them.
// ═══════════════════════════════════════════════════════════════════════════════════════════════════════════════════════

// ─────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
// Leaderboard('global'): lifetime totals per player. Each finished match adds one result, by message only.
// ─────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
module leaderboard_record {
  import temper.* from "./temper"

  type LeaderboardId = Id
  type BoardStatus = | Ranking
  type Row = { status: BoardStatus, matches: User -> int, wins: User -> int, damage: User -> int, results: int }
  type Msg = NoMsgs
  type Ask = NoAsks
  // One finished match: per human player (the AI never appears on the leaderboard), whether their team won and the
  // damage they dealt.
  type ResultIn = { won: User -> bool, dealt: User -> int }

  pure val record: RecordDecl = { name: "Leaderboard", status: "status" }
  pure val moves: List[MoveDecl[BoardStatus]] = [
    // Opening: the first result ever sent creates Leaderboard('global') from its initial value, then applies itself.
    { name: "record_result", from: Opening([Ranking]) },
  ]
  pure val initial: Row = { status: Ranking, matches: Map(), wins: Map(), damage: Map(), results: 0 }

  pure def count(m: User -> int, u: User): int = if (m.keys().contains(u)) m.get(u) else 0

  pure def record_result_guard(t: Row, i: ResultIn, c: Ctx): bool =
    require(by_message(c), "Only a finished GameRoom reports a result.")
    and require(i.dealt.keys().forall(u => i.dealt.get(u) >= 0), "Damage dealt is never negative.")
    and require(i.won.keys() == i.dealt.keys(), "One outcome per player.")
  pure def record_result_apply(t: Row, i: ResultIn, c: Ctx): Move[Row, Do, Msg, Ask] = {
    next: {
      ...t,
      matches: i.won.keys().fold(t.matches, (acc, u) => acc.put(u, count(acc, u) + 1)),
      wins: i.won.keys().fold(t.wins, (acc, u) => acc.put(u, count(acc, u) + (if (i.won.get(u)) 1 else 0))),
      damage: i.dealt.keys().fold(t.damage, (acc, u) => acc.put(u, count(acc, u) + i.dealt.get(u))),
      results: t.results + 1,
    },
    follow: [],
  }

  // INVARIANT (proved by admission): nobody has more wins than matches, and no total is negative.
  val totals_are_sane: bool = rule(
    every(leaderboard_record_rows, b => b.results >= 0 and b.wins.keys().forall(u =>
      b.wins.get(u) >= 0 and b.matches.keys().contains(u) and b.wins.get(u) <= b.matches.get(u))
      and b.damage.keys().forall(u => b.damage.get(u) >= 0)),
    "A player never has more wins than matches, and no total is negative.")
}

// ─────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
// Lobby('global'): the open-room directory every browser on /games watches. GameRooms report their summary to it by
// message (exactly-once, in order per sender); the directory trusts no client, only messages from rooms.
// Temper rows are flat: one map per summary column, keyed by the room's id.
// ─────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
module lobby_record {
  import temper.* from "./temper"

  type LobbyId = Id
  type LobbyStatus = | Listing
  type RoomPhase = PhaseLobby | PhasePlaying | PhaseFinished
  type Row = {
    status: LobbyStatus,
    room_phase: str -> RoomPhase, room_owner: str -> str, room_players: str -> int, room_ready: str -> int, room_updated: str -> Time,
  }
  type Msg = NoMsgs
  type Ask = NoAsks
  type SummaryIn = { phase: RoomPhase, owner_name: str, players: int, ready: int }

  pure val record: RecordDecl = { name: "Lobby", status: "status" }
  pure val moves: List[MoveDecl[LobbyStatus]] = [
    // Opening: the first summary ever sent creates Lobby('global') from its initial value, then applies itself.
    { name: "upsert_room", from: Opening([Listing]) },
    { name: "remove_room", from: Statuses([Listing]) },
    { name: "prune", from: Statuses([Listing]) },
  ]
  pure val initial: Row = { status: Listing, room_phase: Map(), room_owner: Map(), room_players: Map(), room_ready: Map(), room_updated: Map() }
  // Rooms that stopped reporting for 30 minutes drop off the list (the Durable Object did the same on its alarm).
  pure val timers: List[TimerDecl] = [
    { name: "pruning", fires: "prune", when: WaitFor(minutes(30)) },
  ]

  // Keep only the listed rooms in keep (a whole move: Temper wants "next" spelled out as a record).
  pure def without(t: Row, keep: Set[str]): Move[Row, Do, Msg, Ask] = {
    next: {
      ...t,
      room_phase: keep.mapBy(k => t.room_phase.get(k)), room_owner: keep.mapBy(k => t.room_owner.get(k)),
      room_players: keep.mapBy(k => t.room_players.get(k)), room_ready: keep.mapBy(k => t.room_ready.get(k)),
      room_updated: keep.mapBy(k => t.room_updated.get(k)),
    },
    follow: [],
  }

  pure def upsert_room_guard(t: Row, i: SummaryIn, c: Ctx): bool =
    require(by_message(c), "Only a GameRoom reports its own summary.")
    and require(i.players >= 0 and i.players <= 8, "A room holds 0 to 8 players.")
    and require(i.ready >= 0 and i.ready <= i.players, "Ready players are players.")
  pure def upsert_room_apply(t: Row, i: SummaryIn, c: Ctx): Move[Row, Do, Msg, Ask] = {
    next: {
      ...t,
      room_phase: t.room_phase.put(format("{}", [as_text(sender(c))]), i.phase), room_owner: t.room_owner.put(format("{}", [as_text(sender(c))]), i.owner_name),
      room_players: t.room_players.put(format("{}", [as_text(sender(c))]), i.players), room_ready: t.room_ready.put(format("{}", [as_text(sender(c))]), i.ready),
      room_updated: t.room_updated.put(format("{}", [as_text(sender(c))]), c.now),
    },
    follow: [ArmTimer({ timer: "pruning", input: DoPrune(Nothing) })],
  }
  pure def remove_room_guard(t: Row, i: NoInput, c: Ctx): bool = require(by_message(c), "Only a GameRoom removes itself.")
  pure def remove_room_apply(t: Row, i: NoInput, c: Ctx): Move[Row, Do, Msg, Ask] =
    without(t, t.room_phase.keys().exclude(Set(format("{}", [as_text(sender(c))]))))
  pure def prune_guard(t: Row, i: NoInput, c: Ctx): bool = require(by_timer(c), "Pruning runs on its timer.")
  pure def prune_apply(t: Row, i: NoInput, c: Ctx): Move[Row, Do, Msg, Ask] =
    without(t, t.room_updated.keys().filter(k => after(t.room_updated.get(k), minutes(30)) > c.now))

  // No state rule here: the room ids are kernel-made text (format of sender), and Temper refuses rules that read such
  // text. The guards above hold the same facts on every write (0..8 players, ready <= players).
}

// ─────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
// GameRoom('<roomId>'): one match room. This module IS the authoritative game server: it replaces the Durable Object's
// reducer.ts (state + guards) and its alarm scheduling (Temper timers). The heavy pure math (ballistics, damage, AI aim,
// weather dice, next-shooter rotation) runs in the "castle_engine" Rust-to-WASM module; every answer it gives is CHECKED
// by the guard of the move that takes it, so a buggy engine can never break a rule below: it can only be refused.
//
// The life of a room (each name is a status; arrows are moves; [t] = fired by a timer, [m] = by the engine's answer):
//
//   (absent) -open_room-> Lobby (others: join) -start_game-> MatchIntro -match_rolled[m]-> MatchIntro -intro_done[t]-> ActiveTurn
//   ActiveTurn -shoot / ai_fire[t]-> ShootRequested -shot_resolved[m]-> ProjectileInFlight -flight_landed[t]-> ShotSettle
//   ShotSettle -settle_done[t, 2000ms]-> Retaliation? -retaliation_done[t, 2800ms]-> EffectDeparting? -beat_done[t]->
//   EffectArriving? -beat_done[t]-> ActiveTurn               (each "?" status is skipped when nothing happens in it)
//   ActiveTurn -turn_timeout[t, 60s, or 8s grace]-> TurnTransition -turn_advanced[m]-> (the same beats) -> ActiveTurn
//   a lethal shot_resolved[m] or abandon[t] -> Finished -return_to_lobby-> Lobby         any -idle_cleanup[t]-> Closed
//
// Because "downtime" is a real status, SHOOT is simply not a legal move outside ActiveTurn: there is no clock
// comparison to get wrong. Temper's admission explores every interleaving and proves it (shots_only_in_active_turn).
//
// Temper rows are FLAT: fields are numbers, booleans, text, times, sums (enums), and maps of those. So a player is a
// column in several maps keyed by the player (p_name, p_team, p_ready, p_online, p_joined), not a nested object.
// ─────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
module game_room_record {
  import temper.* from "./temper"
  import lobby_record as lobby_record
  import leaderboard_record as leaderboard_record

  type GameRoomId = Id
  type RoomStatus =
    | Lobby | MatchIntro | ActiveTurn | ShootRequested | ProjectileInFlight | ShotSettle | Retaliation
    | EffectDeparting | EffectArriving | TurnTransition | Finished | Closed
  type Team = TeamA | TeamB
  // Who fires this turn: a signed-in human, or the server AI (solo vs AI: the team with no humans at START_GAME).
  type Shooter = Human(User) | Bot | NoShooter
  // The six mutually exclusive global effects. ONE field holds it, so "two global effects at once" cannot even be
  // written down (the original kept two slots, worldEvent + skyWeather, and needed a runtime check for that).
  type GlobalEffect = NoEffect | Tornado | RiverDragon | BloodMoon | DarkMoon | HeavyStorm | LightningStorm
  type EndReason = NotEnded | CastleDestroyed | Abandoned | Forfeit
  type Weapon = BallistaArrow | CatapultBoulder | ArcaneFireball | DragonStrike
  type MissKind = NoMiss | MissGround | MissRiver | MissSpikes | MissOffmap | MissTimeout | MissDragonBlock | MissBarricade
  type CastlePart = NoPart | Tower | Roof | Core
  type Proc = NoProc | CritProc | BurnProc
  type AskKind = AskStart | AskShot | AskAiShot | AskAdvance
  type AnswerKind = Started | Resolved | Advanced

  type Row = {
    status: RoomStatus, lobby: lobby_record::LobbyId, board: leaderboard_record::LeaderboardId,
    // players, one map per column; join order is p_joined
    owner: Opt[User], p_name: User -> str, p_team: User -> Team, p_ready: User -> bool, p_online: User -> bool,
    p_joined: User -> int, join_seq: int,
    team_name_a: str, team_name_b: str,
    // lobby match settings
    effects_enabled: bool, wind_enabled: bool, castle_max_hp: int,
    // the match
    hp_a: int, hp_b: int, max_hp: int, barricade_a: bool, barricade_b: bool,
    ai_team: Opt[Team], match_no: int, match_id: str, map_seed: int, rng_state: int, wind_x: int, wind_y: int,
    turn_no: int, turn_team: Team, shooter: Shooter, last_fired_turn: int,
    turn_starts_at: Time, turn_ends_at: Time, clock_ms: Millis, shooter_grace: bool,
    cursor_a: int, cursor_b: int, skip_a: int, skip_b: int,
    effect: GlobalEffect, effect_turns: int, effect_seed: int, last_global: GlobalEffect, last_sky: GlobalEffect,
    tornado_cd: int, sky_cd: int, mist_a_left: int, mist_a_used: int, mist_b_left: int, mist_b_used: int,
    // the beats still to play before the next turn's clock starts
    beat_ms: Millis, exits: int, arrivals: int, dragon_hit: bool,
    winner: Opt[Team], end_reason: EndReason,
    // per-player stats (humans only)
    s_shots: User -> int, s_hits: User -> int, s_crits: User -> int, s_damage: User -> int,
    // the last shot, for every client's replay (angles/power/coordinates in 1/1000 units)
    has_shot: bool, shot_turn: int, shot_shooter: Shooter, shot_team: Team, shot_weapon: Weapon, shot_angle: int, shot_power: int,
    shot_hit_team: Opt[Team], shot_hit_part: CastlePart, shot_miss: MissKind, shot_damage: int, shot_critical: bool,
    shot_proc: Proc, shot_barricade_team: Opt[Team], shot_last_stand_team: Opt[Team], shot_impact_x: int, shot_impact_y: int,
    shot_duration: int, shot_fired_at: Time, shot_dragon_clock: int,
    started_at: Time, finished_at: Time, offline_since: Opt[Time], last_activity: Time,
  }

  // What a move asks of the engine (the module's input): everything the pure Rust functions need, nothing else.
  type EngineAsk = {
    kind: AskKind, now: Time, rng_state: int, map_seed: int, started_at: Time,
    p_team: User -> Team, p_online: User -> bool, p_joined: User -> int, ai_team: Opt[Team],
    effects_enabled: bool, wind_enabled: bool, castle_max_hp: int,
    hp_a: int, hp_b: int, max_hp: int, barricade_a: bool, barricade_b: bool,
    mist_a_left: int, mist_a_used: int, mist_b_left: int, mist_b_used: int,
    effect: GlobalEffect, effect_turns: int, effect_seed: int, last_global: GlobalEffect, last_sky: GlobalEffect,
    tornado_cd: int, sky_cd: int, wind_x: int, wind_y: int,
    turn_no: int, turn_team: Team, shooter: Shooter, cursor_a: int, cursor_b: int, skip_a: int, skip_b: int,
    weapon: Weapon, angle_milli: int, power_milli: int,
  }
  // What the engine answers. Temper spreads a record answer into the taking move's input, key by key, and that move's
  // guard checks every key before anything commits.
  type AnswerIn = {
    kind: AnswerKind, rng_state: int, match_id: str, map_seed: int, wind_x: int, wind_y: int,
    hp_a: int, hp_b: int, barricade_a: bool, barricade_b: bool,
    mist_a_left: int, mist_a_used: int, mist_b_left: int, mist_b_used: int,
    effect: GlobalEffect, effect_turns: int, effect_seed: int, last_global: GlobalEffect, last_sky: GlobalEffect,
    tornado_cd: int, sky_cd: int,
    next_team: Team, next_shooter: Shooter, cursor_a: int, cursor_b: int, skip_a: int, skip_b: int,
    winner: Opt[Team], dragon_hit: bool, exits: int, arrivals: int, lead: Millis,
    stat_hits: int, stat_crits: int, stat_damage: int,
    shot_weapon: Weapon, shot_angle: int, shot_power: int, shot_hit_team: Opt[Team], shot_hit_part: CastlePart,
    shot_miss: MissKind, shot_damage: int, shot_critical: bool, shot_proc: Proc, shot_barricade_team: Opt[Team],
    shot_last_stand_team: Opt[Team], shot_impact_x: int, shot_impact_y: int, shot_duration: int, shot_dragon_clock: int,
  }
  // A message to another actor is the move it asks of that actor, by the name Temper's generator gives it.
  type Msg =
    | DoUpsert_room(lobby_record::SummaryIn) | DoRemove_room(NoInput) | DoPrune(NoInput)
    | DoRecord_result(leaderboard_record::ResultIn)
  type Ask = EngineAsk

  type OpenIn = { name: str, lobby: lobby_record::LobbyId, board: leaderboard_record::LeaderboardId }
  type JoinIn = { name: str }
  type TeamIn = { team: Team }
  type ReadyIn = { ready: bool }
  type NameIn = { name: str }
  type ConfigIn = { effects_enabled: Opt[bool], wind_enabled: Opt[bool], castle_max_hp: Opt[int] }
  type ShootIn = { weapon: Weapon, angle_milli: int, power_milli: int }

  pure val record: RecordDecl = { name: "GameRoom", status: "status" }
  pure val moves: List[MoveDecl[RoomStatus]] = [
    // ── player moves (requests over HTTP or the WebSocket gateway, each with an Idempotency-Key) ──
    { name: "open_room", from: FirstMove },
    { name: "join", from: Statuses([Lobby]) },
    { name: "join_team", from: Statuses([Lobby]) },
    { name: "set_ready", from: Statuses([Lobby]) },
    { name: "set_team_name", from: Statuses([Lobby]) },
    { name: "set_match_config", from: Statuses([Lobby]) },
    { name: "start_game", from: Statuses([Lobby]) },
    { name: "shoot", from: Statuses([ActiveTurn]) },
    { name: "leave", from: Statuses([Lobby, MatchIntro, ActiveTurn, ShootRequested, ProjectileInFlight, ShotSettle, Retaliation, EffectDeparting, EffectArriving, TurnTransition, Finished]) },
    { name: "connect", from: Statuses([Lobby, MatchIntro, ActiveTurn, ShootRequested, ProjectileInFlight, ShotSettle, Retaliation, EffectDeparting, EffectArriving, TurnTransition, Finished]) },
    { name: "disconnect", from: Statuses([Lobby, MatchIntro, ActiveTurn, ShootRequested, ProjectileInFlight, ShotSettle, Retaliation, EffectDeparting, EffectArriving, TurnTransition, Finished]) },
    { name: "return_to_lobby", from: Statuses([Finished]) },
    // ── engine answers (RunModule: the module's answer becomes the next move) ──
    { name: "match_rolled", from: Statuses([MatchIntro]) },
    { name: "shot_resolved", from: Statuses([ShootRequested]) },
    { name: "turn_advanced", from: Statuses([TurnTransition]) },
    { name: "engine_failed", from: Statuses([MatchIntro, ShootRequested, TurnTransition]) },
    // ── timers (the actor's own millisecond clocks) ──
    { name: "intro_done", from: Statuses([MatchIntro]) },
    { name: "ai_fire", from: Statuses([ActiveTurn]) },
    { name: "flight_landed", from: Statuses([ProjectileInFlight]) },
    { name: "settle_done", from: Statuses([ShotSettle]) },
    { name: "retaliation_done", from: Statuses([Retaliation]) },
    { name: "beat_done", from: Statuses([EffectDeparting, EffectArriving]) },
    { name: "turn_timeout", from: Statuses([ActiveTurn]) },
    { name: "abandon", from: Statuses([MatchIntro, ActiveTurn, ShootRequested, ProjectileInFlight, ShotSettle, Retaliation, EffectDeparting, EffectArriving, TurnTransition]) },
    { name: "idle_cleanup", from: Statuses([Lobby, MatchIntro, ActiveTurn, ShootRequested, ProjectileInFlight, ShotSettle, Retaliation, EffectDeparting, EffectArriving, TurnTransition, Finished]) },
  ]

  // ── Pacing: the same numbers as src/lib/games/castle-siege/pacing.ts ──
  //   ACTION_BEAT_MS = 2000        // POST_SHOT_DELAY, AI_FIRE_DELAY, BETWEEN_EVENTS
  //   EFFECT_ENTER_MS = 4800
  //   EFFECT_EXIT_MS = 2200
  //   TURN_MS = 60000
  //   SHOOTER_RECONNECT_GRACE_MS = 8000
  //   IDLE_TIMEOUT_MS = 300000      // also ABANDON_MS and CLEANUP_MS: 5 minutes
  pure val MAX_PLAYERS: int = 8
  pure val MAX_EVENT_TURNS: int = 6
  pure val ARCANE_MIST_TURNS: int = 4
  pure val ARCANE_MIST_MAX_USES: int = 2
  //   MAX_FLIGHT_MS = 20000

  // Fixed-length statuses: Temper arms the timer on entry and cancels it on exit, so no move has to remember it.
  pure val status_timers: List[StatusTimer[RoomStatus]] = [
    { name: "settling", while_in: ShotSettle, after: milliseconds(2000), fires: "settle_done" },
    { name: "retaliating", while_in: Retaliation, after: milliseconds(2800), fires: "retaliation_done" },
    { name: "ai_thinking", while_in: ActiveTurn, after: milliseconds(2000), fires: "ai_fire" },
    { name: "finished_cleanup", while_in: Finished, after: minutes(5), fires: "idle_cleanup" },
  ]
  // Timers whose length the record decides (read by <timer>_wait), and the 5-minute watchdogs, re-armed on activity.
  pure val timers: List[TimerDecl] = [
    { name: "intro", fires: "intro_done", when: WaitFromRecord },
    { name: "flight", fires: "flight_landed", when: WaitFromRecord },
    { name: "showcase", fires: "beat_done", when: WaitFromRecord },
    { name: "turn_clock", fires: "turn_timeout", when: WaitFromRecord },
    { name: "ai_nudge", fires: "ai_fire", when: WaitFromRecord },
    { name: "idle", fires: "idle_cleanup", when: WaitFor(minutes(5)) },
    { name: "emptied", fires: "idle_cleanup", when: WaitFor(minutes(5)) },
    { name: "abandoning", fires: "abandon", when: WaitFor(minutes(5)) },
  ]
  pure def intro_wait(t: Row): Millis = t.beat_ms
  pure def flight_wait(t: Row): Millis = t.beat_ms
  pure def showcase_wait(t: Row): Millis = t.beat_ms
  pure def turn_clock_wait(t: Row): Millis = t.clock_ms
  // After a reconnect mid-AI-turn: the AI fires 2s into its turn, or right away if that moment has passed.
  pure def ai_nudge_wait(t: Row): Millis =
    if (after(t.turn_starts_at, milliseconds(2000)) > t.last_activity)
      between(t.last_activity, after(t.turn_starts_at, milliseconds(2000)))
    else milliseconds(0)

  // ── Small helpers (pure; Temper inlines them) ──
  pure def is_in_match(s: RoomStatus): bool = s != Lobby and s != Finished and s != Closed
  pure def caller(c: Ctx): User = acting_for(c)
  pure def is_player(t: Row, u: User): bool = t.p_team.keys().contains(u)
  pure def player_count(t: Row): int = t.p_team.keys().size()
  pure def team_size(t: Row, team: Team): int = t.p_team.keys().filter(u => t.p_team.get(u) == team).size()
  pure def anyone_online(online: User -> bool): bool = online.keys().exists(u => online.get(u))
  pure def everyone_ready(t: Row): bool = t.p_team.keys().forall(u => t.p_ready.get(u) and t.p_online.get(u))
  pure def is_owner(t: Row, u: User): bool = t.owner == Some(u)
  // The earliest joiner still here becomes owner (lobby only), or nobody.
  pure def earliest(joined: User -> int): Opt[User] =
    joined.keys().fold(None, (best, u) =>
      if (best == None) Some(u) else if (joined.get(u) < joined.get(or_else(best, u))) Some(u) else best)
  pure def name_of(owner: Opt[User], names: User -> str): str = match owner {
    | Some(u) => if (names.keys().contains(u)) names.get(u) else ""
    | None => ""
  }
  pure def count_ready(ready: User -> bool): int = ready.keys().filter(u => ready.get(u)).size()
  pure def phase_of(s: RoomStatus): lobby_record::RoomPhase =
    if (s == Lobby) lobby_record::PhaseLobby else if (s == Finished or s == Closed) lobby_record::PhaseFinished else lobby_record::PhasePlaying
  // Castle HP snapped to the 50 step and clamped to 100..1000 (protocol.ts clampCastleMaxHp).
  pure def clamp_hp(hp: int): int = smaller(1000, larger(100, ((hp + 25) / 50) * 50))
  pure def mist_ok(left: int, used: int): bool =
    left >= 0 and left <= ARCANE_MIST_TURNS and used >= 0 and used <= ARCANE_MIST_MAX_USES and (left == 0 or used >= 1)
  pure def effect_ok(e: GlobalEffect, turns: int): bool = if (e == NoEffect) turns == 0 else (turns >= 1 and turns <= MAX_EVENT_TURNS)
  pure def zero_stats(t: Row): User -> int = t.p_team.keys().mapBy(u => 0)
  // The human behind a shot (the AI and nobody have no stats row).
  pure def human_of(s: Shooter): Opt[User] = match s { | Human(u) => Some(u) | Bot => None | NoShooter => None }
  // Add d to one player's running stat (a no-op for the AI).
  pure def add_stat(m: User -> int, who: Opt[User], d: int): User -> int = {
    match who {
      | Some(u) => m.put(u, (if (m.keys().contains(u)) m.get(u) else 0) + d)
      | None => m
    }
  }
  pure def drop_key(m: User -> a, u: User): User -> a = m.keys().exclude(Set(u)).mapBy(k => m.get(k))

  // The turn clock: 60s, or 8s when the shooter dropped during the downtime before their turn.
  pure def turn_clock_len(grace: bool): Millis = if (grace) milliseconds(8000) else milliseconds(60000)
  // After the post-shot beat (and any retaliation): departures, then arrivals, each followed by the 2s beat, then the turn.
  pure def beat_status(exits: int, arrivals: int): RoomStatus =
    if (exits > 0) EffectDeparting else if (arrivals > 0) EffectArriving else ActiveTurn
  pure def beat_len(exits: int, arrivals: int): Millis =
    // Each departure is 2.2s + the 2s beat; each arrival 4.8s + the 2s beat (Temper durations are literals, so 1..3 are spelled out).
    if (exits == 1) milliseconds(4200) else if (exits == 2) milliseconds(8400) else if (exits >= 3) milliseconds(12600)
    else if (arrivals == 1) milliseconds(6800) else if (arrivals == 2) milliseconds(13600) else if (arrivals >= 3) milliseconds(20400)
    else milliseconds(0)
  pure def offline_for_5_min(t: Row, c: Ctx): bool = match t.offline_since {
    | Some(s) => c.now >= after(s, milliseconds(300000))
    | None => false
  }
  // The engine's view of the room.
  pure def ask_of(t: Row, kind: AskKind, now: Time, weapon: Weapon, angle: int, power: int): EngineAsk = {
    kind: kind, now: now, rng_state: t.rng_state, map_seed: t.map_seed, started_at: t.started_at,
    p_team: t.p_team, p_online: t.p_online, p_joined: t.p_joined, ai_team: t.ai_team,
    effects_enabled: t.effects_enabled, wind_enabled: t.wind_enabled, castle_max_hp: t.castle_max_hp,
    hp_a: t.hp_a, hp_b: t.hp_b, max_hp: t.max_hp, barricade_a: t.barricade_a, barricade_b: t.barricade_b,
    mist_a_left: t.mist_a_left, mist_a_used: t.mist_a_used, mist_b_left: t.mist_b_left, mist_b_used: t.mist_b_used,
    effect: t.effect, effect_turns: t.effect_turns, effect_seed: t.effect_seed, last_global: t.last_global, last_sky: t.last_sky,
    tornado_cd: t.tornado_cd, sky_cd: t.sky_cd, wind_x: t.wind_x, wind_y: t.wind_y,
    turn_no: t.turn_no, turn_team: t.turn_team, shooter: t.shooter,
    cursor_a: t.cursor_a, cursor_b: t.cursor_b, skip_a: t.skip_a, skip_b: t.skip_b,
    weapon: weapon, angle_milli: angle, power_milli: power,
  }

  // ── What a valid engine answer looks like (the guards below require these) ──
  // The next shooter is a real player on the next team, or the AI on the AI team.
  pure def shooter_ok(t: Row, i: AnswerIn): bool = (match i.next_shooter {
    | Human(u) => t.p_team.keys().contains(u) and t.p_team.get(u) == i.next_team and t.ai_team != Some(i.next_team)
    | Bot => t.ai_team == Some(i.next_team)
    | NoShooter => false
  })
  // A global effect never comes straight back after it ended, an ending effect is remembered as last_global, an
  // active effect only counts down, and with effects off nothing is ever active.
  pure def effects_follow_rules(t: Row, i: AnswerIn): bool =
    effect_ok(i.effect, i.effect_turns)
    and (t.effects_enabled or (i.effect == NoEffect and i.mist_a_left == 0 and i.mist_b_left == 0))
    and (i.effect == NoEffect or i.effect == t.effect or t.effect != NoEffect or i.effect != t.last_global)
    and (t.effect == NoEffect or i.effect == t.effect or i.last_global == t.effect)
    and (i.effect != t.effect or t.effect == NoEffect or i.effect_turns <= t.effect_turns)
    and mist_ok(i.mist_a_left, i.mist_a_used) and mist_ok(i.mist_b_left, i.mist_b_used)
    and i.tornado_cd >= 0 and i.sky_cd >= 0
  // Castles only lose HP, never below 0; a winner means the other castle is at 0, and no winner means both stand.
  pure def castles_ok(t: Row, i: AnswerIn): bool =
    i.hp_a >= 0 and i.hp_a <= t.hp_a and i.hp_b >= 0 and i.hp_b <= t.hp_b
    and (match i.winner {
      | Some(w) => if (w == TeamA) (i.hp_b == 0 and i.hp_a > 0) else (i.hp_a == 0 and i.hp_b > 0)
      | None => i.hp_a > 0 and i.hp_b > 0
    })
  pure def turn_ok(t: Row, i: AnswerIn): bool =
    shooter_ok(t, i) and i.skip_a >= 0 and i.skip_b >= 0 and i.cursor_a >= -1 and i.cursor_b >= -1
    and i.exits >= 0 and i.exits <= 3 and i.arrivals >= 0 and i.arrivals <= 3
    and i.lead <= milliseconds(20000)

  // ═════════════════════ Player moves ═════════════════════
  // A note on style: Temper reads every "next" as a literal record ({ ...t, field: value }), never as a helper's result,
  // so that it can see exactly which fields a move writes. Shared pieces are therefore written out in each move.

  // OPEN_ROOM: the first signed-in person to reach a room id creates it (the old GameRoom did this on first connect)
  // and owns it, on team A. It names the two singletons the room reports to: Lobby('global') and Leaderboard('global').
  pure def open_room_guard(i: OpenIn, c: Ctx): bool =
    require(is_person(c), "Only a signed-in person opens a room.") and require(i.name != "", "A player has a display name.")
  pure def open_room_apply(i: OpenIn, c: Ctx): Move[Row, Do, Msg, Ask] = {
    val u = caller(c)
    {
      next: {
        status: Lobby, lobby: i.lobby, board: i.board,
        owner: Some(u), p_name: Map(u -> i.name), p_team: Map(u -> TeamA), p_ready: Map(u -> false), p_online: Map(u -> true),
        p_joined: Map(u -> 0), join_seq: 1, team_name_a: "", team_name_b: "",
        effects_enabled: true, wind_enabled: true, castle_max_hp: 300,
        hp_a: 300, hp_b: 300, max_hp: 300, barricade_a: true, barricade_b: true,
        ai_team: None, match_no: 0, match_id: "", map_seed: 0, rng_state: 0, wind_x: 0, wind_y: 0,
        turn_no: 0, turn_team: TeamA, shooter: NoShooter, last_fired_turn: 0,
        turn_starts_at: c.now, turn_ends_at: c.now, clock_ms: milliseconds(0), shooter_grace: false,
        cursor_a: -1, cursor_b: -1, skip_a: 0, skip_b: 0,
        effect: NoEffect, effect_turns: 0, effect_seed: 0, last_global: NoEffect, last_sky: NoEffect,
        tornado_cd: 0, sky_cd: 0, mist_a_left: 0, mist_a_used: 0, mist_b_left: 0, mist_b_used: 0,
        beat_ms: milliseconds(0), exits: 0, arrivals: 0, dragon_hit: false, winner: None, end_reason: NotEnded,
        s_shots: Map(u -> 0), s_hits: Map(u -> 0), s_crits: Map(u -> 0), s_damage: Map(u -> 0),
        has_shot: false, shot_turn: 0, shot_shooter: NoShooter, shot_team: TeamA, shot_weapon: BallistaArrow, shot_angle: 0,
        shot_power: 0, shot_hit_team: None, shot_hit_part: NoPart, shot_miss: NoMiss, shot_damage: 0, shot_critical: false,
        shot_proc: NoProc, shot_barricade_team: None, shot_last_stand_team: None, shot_impact_x: 0, shot_impact_y: 0,
        shot_duration: 0, shot_fired_at: c.now, shot_dragon_clock: 0,
        started_at: c.now, finished_at: c.now, offline_since: None, last_activity: c.now,
      },
      follow: [SendToRecord({ to: i.lobby, msg: DoUpsert_room({ phase: lobby_record::PhaseLobby, owner_name: i.name, players: 1, ready: 0 }), paths: no_paths }),
               ArmTimer({ timer: "idle", input: DoIdle_cleanup(Nothing) })],
    }
  }

  // JOIN: a signed-in person enters an open room's lobby, auto-balanced onto the smaller team.
  pure def join_guard(t: Row, i: JoinIn, c: Ctx): bool =
    require(is_person(c), "Only a signed-in person joins.")
    and require(not(is_player(t, caller(c))), "Already in this room: connect instead.")
    and require(player_count(t) < MAX_PLAYERS, "ROOM_FULL: this room is full (8 players).")
    and require(i.name != "", "A player has a display name.")
  pure def join_apply(t: Row, i: JoinIn, c: Ctx): Move[Row, Do, Msg, Ask] = {
    val u = caller(c)
    val team = if (team_size(t, TeamA) <= team_size(t, TeamB)) TeamA else TeamB
    val owner = if (t.owner == None) Some(u) else t.owner
    val names = t.p_name.put(u, i.name)
    val ready = t.p_ready.put(u, false)
    {
      next: {
        ...t, p_name: names, p_team: t.p_team.put(u, team), p_ready: ready,
        p_online: t.p_online.put(u, true), p_joined: t.p_joined.put(u, t.join_seq), join_seq: t.join_seq + 1, owner: owner,
        s_shots: t.s_shots.put(u, 0), s_hits: t.s_hits.put(u, 0), s_crits: t.s_crits.put(u, 0), s_damage: t.s_damage.put(u, 0),
        offline_since: None, last_activity: c.now,
      },
      follow: [SendToRecord({ to: t.lobby, msg: DoUpsert_room({ phase: phase_of(t.status), owner_name: name_of(owner, names), players: names.keys().size(), ready: count_ready(ready) }), paths: no_paths }), ArmTimer({ timer: "idle", input: DoIdle_cleanup(Nothing) }), CancelTimer("emptied")],
    }
  }

  // JOIN_TEAM: switch sides in the lobby (and lose your ready mark), as before.
  pure def join_team_guard(t: Row, i: TeamIn, c: Ctx): bool = require(is_player(t, caller(c)), "NOT_IN_ROOM")
  pure def join_team_apply(t: Row, i: TeamIn, c: Ctx): Move[Row, Do, Msg, Ask] = {
    val u = caller(c)
    val ready = if (t.p_team.get(u) == i.team) t.p_ready else t.p_ready.set(u, false)
    { next: { ...t, last_activity: c.now, p_team: t.p_team.set(u, i.team), p_ready: ready },
      follow: [SendToRecord({ to: t.lobby, msg: DoUpsert_room({ phase: phase_of(t.status), owner_name: name_of(t.owner, t.p_name), players: t.p_name.keys().size(), ready: count_ready(ready) }), paths: no_paths }), ArmTimer({ timer: "idle", input: DoIdle_cleanup(Nothing) })] }
  }

  pure def set_ready_guard(t: Row, i: ReadyIn, c: Ctx): bool = require(is_player(t, caller(c)), "NOT_IN_ROOM")
  pure def set_ready_apply(t: Row, i: ReadyIn, c: Ctx): Move[Row, Do, Msg, Ask] = {
    val ready = t.p_ready.set(caller(c), i.ready)
    { next: { ...t, last_activity: c.now, p_ready: ready },
      follow: [SendToRecord({ to: t.lobby, msg: DoUpsert_room({ phase: phase_of(t.status), owner_name: name_of(t.owner, t.p_name), players: t.p_name.keys().size(), ready: count_ready(ready) }), paths: no_paths }), ArmTimer({ timer: "idle", input: DoIdle_cleanup(Nothing) })] }
  }

  // Sets the caller's OWN team's name ("" restores the default). The gateway trims it and caps it at 24 characters,
  // exactly as the old zod schema did (Temper's text has equality only, no length).
  pure def set_team_name_guard(t: Row, i: NameIn, c: Ctx): bool = require(is_player(t, caller(c)), "NOT_IN_ROOM")
  pure def set_team_name_apply(t: Row, i: NameIn, c: Ctx): Move[Row, Do, Msg, Ask] = {
    val team = t.p_team.get(caller(c))
    { next: { ...t, last_activity: c.now,
              team_name_a: if (team == TeamA) i.name else t.team_name_a,
              team_name_b: if (team == TeamB) i.name else t.team_name_b },
      follow: [ArmTimer({ timer: "idle", input: DoIdle_cleanup(Nothing) })] }
  }

  pure def set_match_config_guard(t: Row, i: ConfigIn, c: Ctx): bool =
    require(is_player(t, caller(c)), "NOT_IN_ROOM")
    and require(is_owner(t, caller(c)), "NOT_OWNER: only the room owner can change match settings.")
  pure def set_match_config_apply(t: Row, i: ConfigIn, c: Ctx): Move[Row, Do, Msg, Ask] = {
    val hp = clamp_hp(or_else(i.castle_max_hp, t.castle_max_hp))
    { next: { ...t, last_activity: c.now, effects_enabled: or_else(i.effects_enabled, t.effects_enabled),
              wind_enabled: or_else(i.wind_enabled, t.wind_enabled), castle_max_hp: hp, max_hp: hp, hp_a: hp, hp_b: hp },
      follow: [ArmTimer({ timer: "idle", input: DoIdle_cleanup(Nothing) })] }
  }

  // START_GAME: the owner starts once everyone is ready and online; an empty team is played by the server AI. The dice
  // (match id, map seed, wind, opening weather, who shoots first) are rolled by the engine: see match_rolled.
  // The engine starts a match from castle_max_hp and the players alone, so it is asked with the lobby's view.
  pure def start_game_guard(t: Row, i: NoInput, c: Ctx): bool =
    require(is_player(t, caller(c)), "NOT_IN_ROOM")
    and require(is_owner(t, caller(c)), "NOT_OWNER: only the room owner can start the match.")
    and require(player_count(t) >= 1, "TEAM_EMPTY: at least one player is needed.")
    and require(everyone_ready(t), "NOT_ALL_READY: everyone must be ready.")
  pure def start_game_apply(t: Row, i: NoInput, c: Ctx): Move[Row, Do, Msg, Ask] = {
    val ai = if (team_size(t, TeamA) == 0) Some(TeamA) else if (team_size(t, TeamB) == 0) Some(TeamB) else None
    {
      next: {
        ...t, hp_a: t.castle_max_hp, hp_b: t.castle_max_hp, max_hp: t.castle_max_hp,
      barricade_a: true, barricade_b: true, match_id: "", turn_no: 0, shooter: NoShooter, last_fired_turn: 0,
      cursor_a: -1, cursor_b: -1, skip_a: 0, skip_b: 0, effect: NoEffect, effect_turns: 0, last_global: NoEffect, last_sky: NoEffect,
      tornado_cd: 0, sky_cd: 0, mist_a_left: 0, mist_a_used: 0, mist_b_left: 0, mist_b_used: 0,
      exits: 0, arrivals: 0, dragon_hit: false, winner: None, end_reason: NotEnded, has_shot: false,
      wind_x: 0, wind_y: 0, shooter_grace: false,
      s_shots: zero_stats(t), s_hits: zero_stats(t), s_crits: zero_stats(t), s_damage: zero_stats(t),
        status: MatchIntro, ai_team: ai, match_no: t.match_no + 1, started_at: c.now,
        last_activity: c.now, offline_since: None, beat_ms: milliseconds(0),
      },
      follow: [RunModule({ mod: "castle_engine", input: ask_of(t, AskStart, c.now, BallistaArrow, 0, 0), paths: { applied: ["match_rolled", "shot_resolved", "turn_advanced", "engine_failed"], failed: ["engine_failed"], unknown: ["engine_failed"], refused: ["engine_failed"] } }), SendToRecord({ to: t.lobby, msg: DoUpsert_room({ phase: phase_of(MatchIntro), owner_name: name_of(t.owner, t.p_name), players: t.p_name.keys().size(), ready: count_ready(t.p_ready) }), paths: no_paths }), ArmTimer({ timer: "idle", input: DoIdle_cleanup(Nothing) })],
    }
  }

  // SHOOT: only legal in ActiveTurn (the moves table), only for the active shooter, at most once per turn.
  pure def shoot_guard(t: Row, i: ShootIn, c: Ctx): bool =
    require(is_player(t, caller(c)), "NOT_IN_ROOM")
    and require(t.shooter == Human(caller(c)), "NOT_YOUR_TURN: it is not your turn.")
    and require(c.now <= t.turn_ends_at, "TURN_EXPIRED: your turn timed out.")
    and require(t.last_fired_turn < t.turn_no, "This turn already fired its one shot.")
    and require(i.weapon != DragonStrike or t.effect != RiverDragon, "DRAGON_UNAVAILABLE: the dragon is already in the sky.")
  pure def shoot_apply(t: Row, i: ShootIn, c: Ctx): Move[Row, Do, Msg, Ask] =
    { next: { ...t, status: ShootRequested, last_fired_turn: t.turn_no, last_activity: c.now },
      follow: [RunModule({ mod: "castle_engine", input: ask_of(t, AskShot, c.now, i.weapon, i.angle_milli, i.power_milli), paths: { applied: ["match_rolled", "shot_resolved", "turn_advanced", "engine_failed"], failed: ["engine_failed"], unknown: ["engine_failed"], refused: ["engine_failed"] } }), CancelTimer("turn_clock"), ArmTimer({ timer: "idle", input: DoIdle_cleanup(Nothing) })] }

  // LEAVE: in the lobby the player is removed; mid-match a leave is a disconnect (the team keeps fighting).
  pure def leave_guard(t: Row, i: NoInput, c: Ctx): bool = require(is_player(t, caller(c)), "NOT_IN_ROOM")
  pure def leave_apply(t: Row, i: NoInput, c: Ctx): Move[Row, Do, Msg, Ask] = {
    val u = caller(c)
    val in_lobby = t.status == Lobby
    // In the lobby the player is removed outright (and ownership passes to the earliest joiner still here) ...
    val names = if (in_lobby) drop_key(t.p_name, u) else t.p_name
    val teams = if (in_lobby) drop_key(t.p_team, u) else t.p_team
    val ready = if (in_lobby) drop_key(t.p_ready, u) else t.p_ready
    val joined = if (in_lobby) drop_key(t.p_joined, u) else t.p_joined
    val owner = if (in_lobby and t.owner == Some(u)) earliest(joined) else t.owner
    // ... mid-match they only go offline: the running shooter's clock shrinks to at most 8s (the reconnect grace).
    val online = if (in_lobby) drop_key(t.p_online, u) else t.p_online.set(u, false)
    val shooting = t.shooter == Human(u)
    val grace_end = after(c.now, milliseconds(8000))
    val ends = if (shooting and t.status == ActiveTurn and grace_end < t.turn_ends_at) grace_end else t.turn_ends_at
    { next: { ...t, p_name: names, p_team: teams, p_ready: ready, p_joined: joined, p_online: online, owner: owner,
      s_shots: if (in_lobby) drop_key(t.s_shots, u) else t.s_shots, s_hits: if (in_lobby) drop_key(t.s_hits, u) else t.s_hits,
      s_crits: if (in_lobby) drop_key(t.s_crits, u) else t.s_crits, s_damage: if (in_lobby) drop_key(t.s_damage, u) else t.s_damage,
      turn_ends_at: ends, clock_ms: if (ends > c.now) between(c.now, ends) else milliseconds(0),
      shooter_grace: t.shooter_grace or (shooting and t.status != ActiveTurn and is_in_match(t.status)),
      offline_since: if (anyone_online(online)) t.offline_since else Some(or_else(t.offline_since, c.now)), last_activity: c.now },
      follow: if (t.status == ActiveTurn) [SendToRecord({ to: t.lobby, msg: DoUpsert_room({ phase: phase_of(t.status), owner_name: name_of(owner, names), players: names.keys().size(), ready: count_ready(ready) }), paths: no_paths }), ArmTimer({ timer: "idle", input: DoIdle_cleanup(Nothing) }), ArmTimer({ timer: "turn_clock", input: DoTurn_timeout(Nothing) }), ArmTimer({ timer: "abandoning", input: DoAbandon(Nothing) })]
              else [SendToRecord({ to: t.lobby, msg: DoUpsert_room({ phase: phase_of(t.status), owner_name: name_of(owner, names), players: names.keys().size(), ready: count_ready(ready) }), paths: no_paths }), ArmTimer({ timer: "idle", input: DoIdle_cleanup(Nothing) }), ArmTimer({ timer: "emptied", input: DoIdle_cleanup(Nothing) }),
                    ArmTimer({ timer: "abandoning", input: DoAbandon(Nothing) })] }
  }

  // CONNECT: a member's (re)connection. Reading the room at the returned position is the whole catch-up.
  pure def connect_guard(t: Row, i: NoInput, c: Ctx): bool = require(is_player(t, caller(c)), "Not a player: watch only.")
  pure def connect_apply(t: Row, i: NoInput, c: Ctx): Move[Row, Do, Msg, Ask] =
    { next: { ...t, p_online: t.p_online.set(caller(c), true), offline_since: None, last_activity: c.now },
      follow: if (t.status == ActiveTurn) [ArmTimer({ timer: "idle", input: DoIdle_cleanup(Nothing) }), CancelTimer("abandoning"), ArmTimer({ timer: "ai_nudge", input: DoAi_fire(Nothing) })]
              else [ArmTimer({ timer: "idle", input: DoIdle_cleanup(Nothing) }), CancelTimer("abandoning"), CancelTimer("emptied")] }

  // DISCONNECT: the gateway reports a dropped socket. Not human activity, so the idle window is NOT restarted.
  pure def disconnect_guard(t: Row, i: NoInput, c: Ctx): bool = require(is_player(t, caller(c)), "NOT_IN_ROOM")
  pure def disconnect_apply(t: Row, i: NoInput, c: Ctx): Move[Row, Do, Msg, Ask] = {
    val u = caller(c)
    val in_lobby = t.status == Lobby
    // In the lobby the player is removed outright (and ownership passes to the earliest joiner still here) ...
    val names = if (in_lobby) drop_key(t.p_name, u) else t.p_name
    val teams = if (in_lobby) drop_key(t.p_team, u) else t.p_team
    val ready = if (in_lobby) drop_key(t.p_ready, u) else t.p_ready
    val joined = if (in_lobby) drop_key(t.p_joined, u) else t.p_joined
    val owner = if (in_lobby and t.owner == Some(u)) earliest(joined) else t.owner
    // ... mid-match they only go offline: the running shooter's clock shrinks to at most 8s (the reconnect grace).
    val online = if (in_lobby) drop_key(t.p_online, u) else t.p_online.set(u, false)
    val shooting = t.shooter == Human(u)
    val grace_end = after(c.now, milliseconds(8000))
    val ends = if (shooting and t.status == ActiveTurn and grace_end < t.turn_ends_at) grace_end else t.turn_ends_at
    { next: { ...t, p_name: names, p_team: teams, p_ready: ready, p_joined: joined, p_online: online, owner: owner,
      s_shots: if (in_lobby) drop_key(t.s_shots, u) else t.s_shots, s_hits: if (in_lobby) drop_key(t.s_hits, u) else t.s_hits,
      s_crits: if (in_lobby) drop_key(t.s_crits, u) else t.s_crits, s_damage: if (in_lobby) drop_key(t.s_damage, u) else t.s_damage,
      turn_ends_at: ends, clock_ms: if (ends > c.now) between(c.now, ends) else milliseconds(0),
      shooter_grace: t.shooter_grace or (shooting and t.status != ActiveTurn and is_in_match(t.status)),
      offline_since: if (anyone_online(online)) t.offline_since else Some(or_else(t.offline_since, c.now)) },
      follow: if (t.status == ActiveTurn) [SendToRecord({ to: t.lobby, msg: DoUpsert_room({ phase: phase_of(t.status), owner_name: name_of(owner, names), players: names.keys().size(), ready: count_ready(ready) }), paths: no_paths }), ArmTimer({ timer: "turn_clock", input: DoTurn_timeout(Nothing) }), ArmTimer({ timer: "abandoning", input: DoAbandon(Nothing) })]
              else [SendToRecord({ to: t.lobby, msg: DoUpsert_room({ phase: phase_of(t.status), owner_name: name_of(owner, names), players: names.keys().size(), ready: count_ready(ready) }), paths: no_paths }), ArmTimer({ timer: "emptied", input: DoIdle_cleanup(Nothing) }),
                    ArmTimer({ timer: "abandoning", input: DoAbandon(Nothing) })] }
  }

  pure def return_to_lobby_guard(t: Row, i: NoInput, c: Ctx): bool =
    require(is_player(t, caller(c)), "NOT_IN_ROOM")
    and require(is_owner(t, caller(c)), "NOT_OWNER: only the room owner can return to the lobby.")
  pure def return_to_lobby_apply(t: Row, i: NoInput, c: Ctx): Move[Row, Do, Msg, Ask] = {
    val ready = t.p_team.keys().mapBy(p => false)
    { next: { ...t, hp_a: t.castle_max_hp, hp_b: t.castle_max_hp, max_hp: t.castle_max_hp,
      barricade_a: true, barricade_b: true, ai_team: None, match_id: "", turn_no: 0, shooter: NoShooter, last_fired_turn: 0,
      cursor_a: -1, cursor_b: -1, skip_a: 0, skip_b: 0, effect: NoEffect, effect_turns: 0, last_global: NoEffect, last_sky: NoEffect,
      tornado_cd: 0, sky_cd: 0, mist_a_left: 0, mist_a_used: 0, mist_b_left: 0, mist_b_used: 0,
      exits: 0, arrivals: 0, dragon_hit: false, winner: None, end_reason: NotEnded, has_shot: false,
      wind_x: 0, wind_y: 0, shooter_grace: false,
      s_shots: zero_stats(t), s_hits: zero_stats(t), s_crits: zero_stats(t), s_damage: zero_stats(t), status: Lobby, p_ready: ready, last_activity: c.now,
              offline_since: if (anyone_online(t.p_online)) None else Some(c.now) },
      follow: [SendToRecord({ to: t.lobby, msg: DoUpsert_room({ phase: phase_of(Lobby), owner_name: name_of(t.owner, t.p_name), players: t.p_name.keys().size(), ready: count_ready(ready) }), paths: no_paths }), ArmTimer({ timer: "idle", input: DoIdle_cleanup(Nothing) })] }
  }

  // ═════════════════════ Engine answers ═════════════════════

  pure def match_rolled_guard(t: Row, i: AnswerIn, c: Ctx): bool =
    require(by_module_answer(c), "Only the engine rolls a match.")
    and require(i.kind == Started, "A start answer.")
    and require(t.match_id == "", "Rolled once per match.")
    and require(i.match_id != "", "A match has an id.")
    and require(i.hp_a == t.hp_a and i.hp_b == t.hp_b and i.winner == None, "Castles start full.")
    and require(t.wind_enabled or (i.wind_x == 0 and i.wind_y == 0), "Wind off means no wind.")
    and require(effects_follow_rules(t, i), "The opening weather follows the effect rules.")
    and require(turn_ok(t, i), "The first shooter is valid.")
  pure def match_rolled_apply(t: Row, i: AnswerIn, c: Ctx): Move[Row, Do, Msg, Ask] =
    { next: { ...t, rng_state: i.rng_state, hp_a: i.hp_a, hp_b: i.hp_b, barricade_a: i.barricade_a, barricade_b: i.barricade_b,
      mist_a_left: i.mist_a_left, mist_a_used: i.mist_a_used, mist_b_left: i.mist_b_left, mist_b_used: i.mist_b_used,
      effect: i.effect, effect_turns: i.effect_turns, effect_seed: i.effect_seed, last_global: i.last_global, last_sky: i.last_sky,
      tornado_cd: i.tornado_cd, sky_cd: i.sky_cd,
      turn_no: t.turn_no + 1, turn_team: i.next_team, shooter: i.next_shooter,
      cursor_a: i.cursor_a, cursor_b: i.cursor_b, skip_a: i.skip_a, skip_b: i.skip_b, dragon_hit: i.dragon_hit,
              match_id: i.match_id, map_seed: i.map_seed, wind_x: i.wind_x, wind_y: i.wind_y,
              beat_ms: i.lead, exits: 0, arrivals: 0 },
      follow: [ArmTimer({ timer: "intro", input: DoIntro_done(Nothing) })] }

  pure def shot_resolved_guard(t: Row, i: AnswerIn, c: Ctx): bool =
    require(by_module_answer(c), "Only the engine resolves a shot.")
    and require(i.kind == Resolved, "A shot answer.")
    and require(castles_ok(t, i), "Castles only lose HP, and a winner means the other castle fell.")
    and require(effects_follow_rules(t, i), "Effects follow their rules.")
    and require(turn_ok(t, i) or i.winner != None, "The next shooter is valid.")
    and require(i.stat_damage >= 0 and i.stat_hits >= 0 and i.stat_hits <= 1 and i.stat_crits >= 0 and i.stat_crits <= 1, "One shot's stats.")
    and require(i.lead <= milliseconds(20000), "A flight lasts at most 20s.")
  // A winning shot ends the match (and reports to the leaderboard); any other shot flies for lead, then settles.
  pure def shot_resolved_apply(t: Row, i: AnswerIn, c: Ctx): Move[Row, Do, Msg, Ask] = {
    val human = human_of(t.shooter)
    val damage = add_stat(t.s_damage, human, i.stat_damage)
    val won = i.winner != None
    val s = if (won) Finished else ProjectileInFlight
    {
      next: {
        ...t, status: s,
        s_shots: add_stat(t.s_shots, human, 1), s_hits: add_stat(t.s_hits, human, i.stat_hits),
        s_crits: add_stat(t.s_crits, human, i.stat_crits), s_damage: damage,
        has_shot: true, shot_turn: t.turn_no, shot_shooter: t.shooter, shot_team: t.turn_team, shot_weapon: i.shot_weapon,
        shot_angle: i.shot_angle, shot_power: i.shot_power, shot_hit_team: i.shot_hit_team, shot_hit_part: i.shot_hit_part,
        shot_miss: i.shot_miss, shot_damage: i.shot_damage, shot_critical: i.shot_critical, shot_proc: i.shot_proc,
        shot_barricade_team: i.shot_barricade_team, shot_last_stand_team: i.shot_last_stand_team,
        shot_impact_x: i.shot_impact_x, shot_impact_y: i.shot_impact_y, shot_duration: i.shot_duration,
        shot_fired_at: c.now, shot_dragon_clock: i.shot_dragon_clock,
        rng_state: i.rng_state, hp_a: i.hp_a, hp_b: i.hp_b, barricade_a: i.barricade_a, barricade_b: i.barricade_b,
        winner: i.winner, end_reason: if (won) CastleDestroyed else t.end_reason,
        finished_at: if (won) after(c.now, i.lead) else t.finished_at,
        beat_ms: i.lead,
        // The rest of the engine's answer (the next turn) only applies when the match goes on.
        mist_a_left: if (won) t.mist_a_left else i.mist_a_left, mist_a_used: if (won) t.mist_a_used else i.mist_a_used,
        mist_b_left: if (won) t.mist_b_left else i.mist_b_left, mist_b_used: if (won) t.mist_b_used else i.mist_b_used,
        effect: if (won) t.effect else i.effect, effect_turns: if (won) t.effect_turns else i.effect_turns,
        effect_seed: if (won) t.effect_seed else i.effect_seed,
        last_global: if (won) t.last_global else i.last_global, last_sky: if (won) t.last_sky else i.last_sky,
        tornado_cd: if (won) t.tornado_cd else i.tornado_cd, sky_cd: if (won) t.sky_cd else i.sky_cd,
        turn_no: if (won) t.turn_no else t.turn_no + 1, turn_team: if (won) t.turn_team else i.next_team,
        shooter: if (won) NoShooter else i.next_shooter,
        cursor_a: if (won) t.cursor_a else i.cursor_a, cursor_b: if (won) t.cursor_b else i.cursor_b,
        skip_a: if (won) t.skip_a else i.skip_a, skip_b: if (won) t.skip_b else i.skip_b,
        exits: if (won) 0 else i.exits, arrivals: if (won) 0 else i.arrivals, dragon_hit: if (won) false else i.dragon_hit,
      },
      follow: if (s == Finished) [SendToRecord({ to: t.board, msg: DoRecord_result({ won: t.p_team.keys().mapBy(p => i.winner == Some(t.p_team.get(p))), dealt: t.p_team.keys().mapBy(p => if (damage.keys().contains(p)) damage.get(p) else 0) }), paths: no_paths }), SendToRecord({ to: t.lobby, msg: DoUpsert_room({ phase: phase_of(Finished), owner_name: name_of(t.owner, t.p_name), players: t.p_name.keys().size(), ready: count_ready(t.p_ready) }), paths: no_paths })]
              else [ArmTimer({ timer: "flight", input: DoFlight_landed(Nothing) })],
    }
  }

  pure def turn_advanced_guard(t: Row, i: AnswerIn, c: Ctx): bool =
    require(by_module_answer(c), "Only the engine advances a timed-out turn.")
    and require(i.kind == Advanced, "An advance answer.")
    and require(i.hp_a == t.hp_a and i.hp_b == t.hp_b and i.winner == None, "A timeout deals no damage.")
    and require(effects_follow_rules(t, i), "Effects follow their rules.")
    and require(turn_ok(t, i), "The next shooter is valid.")
  pure def turn_advanced_apply(t: Row, i: AnswerIn, c: Ctx): Move[Row, Do, Msg, Ask] = {
    val s = beat_status(i.exits, i.arrivals)
    { next: { ...t, rng_state: i.rng_state, hp_a: i.hp_a, hp_b: i.hp_b, barricade_a: i.barricade_a, barricade_b: i.barricade_b,
      mist_a_left: i.mist_a_left, mist_a_used: i.mist_a_used, mist_b_left: i.mist_b_left, mist_b_used: i.mist_b_used,
      effect: i.effect, effect_turns: i.effect_turns, effect_seed: i.effect_seed, last_global: i.last_global, last_sky: i.last_sky,
      tornado_cd: i.tornado_cd, sky_cd: i.sky_cd,
      turn_no: t.turn_no + 1, turn_team: i.next_team, shooter: i.next_shooter,
      cursor_a: i.cursor_a, cursor_b: i.cursor_b, skip_a: i.skip_a, skip_b: i.skip_b, dragon_hit: i.dragon_hit, status: s, beat_ms: beat_len(i.exits, i.arrivals),
      exits: if (s == EffectDeparting) 0 else i.exits, arrivals: if (s == EffectArriving) 0 else i.arrivals,
      turn_starts_at: if (s == ActiveTurn) c.now else t.turn_starts_at,
      turn_ends_at: if (s == ActiveTurn) after(c.now, turn_clock_len(t.shooter_grace)) else t.turn_ends_at,
      clock_ms: if (s == ActiveTurn) turn_clock_len(t.shooter_grace) else t.clock_ms,
      shooter_grace: if (s == ActiveTurn) false else t.shooter_grace },
      follow: if (s == ActiveTurn) [ArmTimer({ timer: "turn_clock", input: DoTurn_timeout(Nothing) })] else [ArmTimer({ timer: "showcase", input: DoBeat_done(Nothing) })] }
  }

  // The engine failed, refused, or gave an answer no guard accepts: undo the request, never guess.
  pure def engine_failed_guard(t: Row, i: NoInput, c: Ctx): bool = require(by_module_answer(c), "Only a module outcome.")
  pure def engine_failed_apply(t: Row, i: NoInput, c: Ctx): Move[Row, Do, Msg, Ask] = {
    val s = if (t.status == MatchIntro) Lobby else if (t.status == ShootRequested) ActiveTurn else t.status
    {
      next: {
        ...t, status: s,
        // From MatchIntro: back to a clean lobby (as the old START_GAME failing did) ...
        hp_a: if (s == Lobby) t.castle_max_hp else t.hp_a,
        hp_b: if (s == Lobby) t.castle_max_hp else t.hp_b,
        max_hp: if (s == Lobby) t.castle_max_hp else t.max_hp,
        barricade_a: if (s == Lobby) true else t.barricade_a,
        barricade_b: if (s == Lobby) true else t.barricade_b,
        ai_team: if (s == Lobby) None else t.ai_team,
        match_id: if (s == Lobby) "" else t.match_id,
        turn_no: if (s == Lobby) 0 else t.turn_no,
        shooter: if (s == Lobby) NoShooter else t.shooter,
        cursor_a: if (s == Lobby) -1 else t.cursor_a,
        cursor_b: if (s == Lobby) -1 else t.cursor_b,
        skip_a: if (s == Lobby) 0 else t.skip_a,
        skip_b: if (s == Lobby) 0 else t.skip_b,
        effect: if (s == Lobby) NoEffect else t.effect,
        effect_turns: if (s == Lobby) 0 else t.effect_turns,
        last_global: if (s == Lobby) NoEffect else t.last_global,
        last_sky: if (s == Lobby) NoEffect else t.last_sky,
        tornado_cd: if (s == Lobby) 0 else t.tornado_cd,
        sky_cd: if (s == Lobby) 0 else t.sky_cd,
        mist_a_left: if (s == Lobby) 0 else t.mist_a_left,
        mist_a_used: if (s == Lobby) 0 else t.mist_a_used,
        mist_b_left: if (s == Lobby) 0 else t.mist_b_left,
        mist_b_used: if (s == Lobby) 0 else t.mist_b_used,
        exits: if (s == Lobby) 0 else t.exits,
        arrivals: if (s == Lobby) 0 else t.arrivals,
        dragon_hit: if (s == Lobby) false else t.dragon_hit,
        winner: if (s == Lobby) None else t.winner,
        end_reason: if (s == Lobby) NotEnded else t.end_reason,
        has_shot: if (s == Lobby) false else t.has_shot,
        wind_x: if (s == Lobby) 0 else t.wind_x,
        wind_y: if (s == Lobby) 0 else t.wind_y,
        shooter_grace: if (s == Lobby) false else t.shooter_grace,
        s_shots: if (s == Lobby) zero_stats(t) else t.s_shots,
        s_hits: if (s == Lobby) zero_stats(t) else t.s_hits,
        s_crits: if (s == Lobby) zero_stats(t) else t.s_crits,
        s_damage: if (s == Lobby) zero_stats(t) else t.s_damage,
        p_ready: if (s == Lobby) t.p_team.keys().mapBy(p => false) else t.p_ready,
        // ... from ShootRequested: the shot never happened, so the turn's clock runs on (what is left of it).
        last_fired_turn: if (s == Lobby) 0 else if (s == ActiveTurn) t.turn_no - 1 else t.last_fired_turn,
        clock_ms: if (s == ActiveTurn and t.turn_ends_at > c.now) between(c.now, t.turn_ends_at) else if (s == ActiveTurn) milliseconds(0) else t.clock_ms,
      },
      follow: if (s == Lobby) [SendToRecord({ to: t.lobby, msg: DoUpsert_room({ phase: phase_of(Lobby), owner_name: name_of(t.owner, t.p_name), players: t.p_name.keys().size(), ready: count_ready(t.p_team.keys().mapBy(p => false)) }), paths: no_paths })]
              else if (s == ActiveTurn) [ArmTimer({ timer: "turn_clock", input: DoTurn_timeout(Nothing) })]
              else [RunModule({ mod: "castle_engine", input: ask_of(t, AskAdvance, c.now, BallistaArrow, 0, 0), paths: { applied: ["match_rolled", "shot_resolved", "turn_advanced", "engine_failed"], failed: ["engine_failed"], unknown: ["engine_failed"], refused: ["engine_failed"] } })],
    }
  }

  // ═════════════════════ Timers ═════════════════════

  pure def intro_done_guard(t: Row, i: NoInput, c: Ctx): bool =
    require(by_timer(c), "The intro ends on its timer.") and require(t.match_id != "", "The match was rolled.")
  pure def intro_done_apply(t: Row, i: NoInput, c: Ctx): Move[Row, Do, Msg, Ask] =
    { next: { ...t, status: ActiveTurn, turn_starts_at: c.now, turn_ends_at: after(c.now, turn_clock_len(t.shooter_grace)),
              clock_ms: turn_clock_len(t.shooter_grace), shooter_grace: false },
      follow: [ArmTimer({ timer: "turn_clock", input: DoTurn_timeout(Nothing) })] }

  // The AI fires AI_FIRE_DELAY (2s) into its turn, and only while a human is connected (else its turn times out).
  pure def ai_fire_guard(t: Row, i: NoInput, c: Ctx): bool =
    require(by_timer(c), "The AI fires on its timer.")
    and require(t.shooter == Bot, "Only on the AI's turn.")
    and require(anyone_online(t.p_online), "The AI holds fire while everyone is offline.")
    and require(t.last_fired_turn < t.turn_no, "One shot per turn.")
    and require(c.now <= t.turn_ends_at, "Not after the turn ended.")
  pure def ai_fire_apply(t: Row, i: NoInput, c: Ctx): Move[Row, Do, Msg, Ask] =
    { next: { ...t, status: ShootRequested, last_fired_turn: t.turn_no },
      follow: [RunModule({ mod: "castle_engine", input: ask_of(t, AskAiShot, c.now, BallistaArrow, 0, 0), paths: { applied: ["match_rolled", "shot_resolved", "turn_advanced", "engine_failed"], failed: ["engine_failed"], unknown: ["engine_failed"], refused: ["engine_failed"] } }), CancelTimer("turn_clock")] }

  pure def flight_landed_guard(t: Row, i: NoInput, c: Ctx): bool = require(by_timer(c), "The projectile lands on its timer.")
  pure def flight_landed_apply(t: Row, i: NoInput, c: Ctx): Move[Row, Do, Msg, Ask] = { next: { ...t, status: ShotSettle }, follow: [] }

  // After the 2s post-shot beat: the dragon's retaliation (2.8s) if it was hit, else the effect showcase, else the turn.
  pure def settle_done_guard(t: Row, i: NoInput, c: Ctx): bool = require(by_timer(c), "The post-shot beat ends on its timer.")
  pure def settle_done_apply(t: Row, i: NoInput, c: Ctx): Move[Row, Do, Msg, Ask] = {
    val s = if (t.dragon_hit) Retaliation else beat_status(t.exits, t.arrivals)
    { next: { ...t, status: s, beat_ms: beat_len(t.exits, t.arrivals),
      exits: if (s == EffectDeparting) 0 else t.exits, arrivals: if (s == EffectArriving) 0 else t.arrivals,
      turn_starts_at: if (s == ActiveTurn) c.now else t.turn_starts_at,
      turn_ends_at: if (s == ActiveTurn) after(c.now, turn_clock_len(t.shooter_grace)) else t.turn_ends_at,
      clock_ms: if (s == ActiveTurn) turn_clock_len(t.shooter_grace) else t.clock_ms,
      shooter_grace: if (s == ActiveTurn) false else t.shooter_grace, dragon_hit: false },
      follow: if (s == ActiveTurn) [ArmTimer({ timer: "turn_clock", input: DoTurn_timeout(Nothing) })] else if (s == Retaliation) [] else [ArmTimer({ timer: "showcase", input: DoBeat_done(Nothing) })] }
  }

  pure def retaliation_done_guard(t: Row, i: NoInput, c: Ctx): bool = require(by_timer(c), "The dragon's flight ends on its timer.")
  pure def retaliation_done_apply(t: Row, i: NoInput, c: Ctx): Move[Row, Do, Msg, Ask] = {
    val s = beat_status(t.exits, t.arrivals)
    { next: { ...t, status: s, beat_ms: beat_len(t.exits, t.arrivals),
      exits: if (s == EffectDeparting) 0 else t.exits, arrivals: if (s == EffectArriving) 0 else t.arrivals,
      turn_starts_at: if (s == ActiveTurn) c.now else t.turn_starts_at,
      turn_ends_at: if (s == ActiveTurn) after(c.now, turn_clock_len(t.shooter_grace)) else t.turn_ends_at,
      clock_ms: if (s == ActiveTurn) turn_clock_len(t.shooter_grace) else t.clock_ms,
      shooter_grace: if (s == ActiveTurn) false else t.shooter_grace }, follow: if (s == ActiveTurn) [ArmTimer({ timer: "turn_clock", input: DoTurn_timeout(Nothing) })] else [ArmTimer({ timer: "showcase", input: DoBeat_done(Nothing) })] }
  }

  pure def beat_done_guard(t: Row, i: NoInput, c: Ctx): bool = require(by_timer(c), "A showcase ends on its timer.")
  pure def beat_done_apply(t: Row, i: NoInput, c: Ctx): Move[Row, Do, Msg, Ask] = {
    val s = beat_status(t.exits, t.arrivals)
    { next: { ...t, status: s, beat_ms: beat_len(t.exits, t.arrivals),
      exits: if (s == EffectDeparting) 0 else t.exits, arrivals: if (s == EffectArriving) 0 else t.arrivals,
      turn_starts_at: if (s == ActiveTurn) c.now else t.turn_starts_at,
      turn_ends_at: if (s == ActiveTurn) after(c.now, turn_clock_len(t.shooter_grace)) else t.turn_ends_at,
      clock_ms: if (s == ActiveTurn) turn_clock_len(t.shooter_grace) else t.clock_ms,
      shooter_grace: if (s == ActiveTurn) false else t.shooter_grace }, follow: if (s == ActiveTurn) [ArmTimer({ timer: "turn_clock", input: DoTurn_timeout(Nothing) })] else [ArmTimer({ timer: "showcase", input: DoBeat_done(Nothing) })] }
  }

  pure def turn_timeout_guard(t: Row, i: NoInput, c: Ctx): bool =
    require(by_timer(c), "A turn times out on its clock.") and require(c.now >= t.turn_ends_at, "Not before the clock ran out.")
  pure def turn_timeout_apply(t: Row, i: NoInput, c: Ctx): Move[Row, Do, Msg, Ask] =
    { next: { ...t, status: TurnTransition }, follow: [RunModule({ mod: "castle_engine", input: ask_of(t, AskAdvance, c.now, BallistaArrow, 0, 0), paths: { applied: ["match_rolled", "shot_resolved", "turn_advanced", "engine_failed"], failed: ["engine_failed"], unknown: ["engine_failed"], refused: ["engine_failed"] } })] }

  // Every player offline for 5 minutes mid-match: the match ends as abandoned (no winner).
  pure def abandon_guard(t: Row, i: NoInput, c: Ctx): bool =
    require(by_timer(c), "Abandon runs on its timer.")
    and require(not(anyone_online(t.p_online)), "Someone is still online.")
    and require(offline_for_5_min(t, c), "Not offline for 5 minutes yet.")
  pure def abandon_apply(t: Row, i: NoInput, c: Ctx): Move[Row, Do, Msg, Ask] =
    { next: { ...t, status: Finished, winner: None, end_reason: Abandoned, finished_at: c.now, shooter: NoShooter },
      follow: [SendToRecord({ to: t.board, msg: DoRecord_result({ won: t.p_team.keys().mapBy(p => None == Some(t.p_team.get(p))), dealt: t.p_team.keys().mapBy(p => if (t.s_damage.keys().contains(p)) t.s_damage.get(p) else 0) }), paths: no_paths }), SendToRecord({ to: t.lobby, msg: DoUpsert_room({ phase: phase_of(Finished), owner_name: name_of(t.owner, t.p_name), players: t.p_name.keys().size(), ready: count_ready(t.p_ready) }), paths: no_paths })] }

  // The 5-minute kill-switch: no real human activity, an empty or all-offline lobby, or a finished room: close it.
  pure def idle_cleanup_guard(t: Row, i: NoInput, c: Ctx): bool =
    require(by_timer(c), "Cleanup runs on its timer.")
    and require(
      c.now >= after(t.last_activity, milliseconds(300000))
      or (t.status == Finished and c.now >= after(t.finished_at, milliseconds(300000)))
      or (t.status == Lobby and not(anyone_online(t.p_online)) and offline_for_5_min(t, c)),
      "Not idle for 5 minutes yet.")
  pure def idle_cleanup_apply(t: Row, i: NoInput, c: Ctx): Move[Row, Do, Msg, Ask] =
    { next: { ...t, status: Closed }, follow: [SendToRecord({ to: t.lobby, msg: DoRemove_room(Nothing), paths: no_paths })] }

  // ═════════════════════ INVARIANTS: proved by Temper admission over every reachable state ═════════════════════
  // rule(...) must hold in EVERY state of EVERY GameRoom; step_rule(before, after) must hold across EVERY move.
  val castle_hp_in_range: bool = rule(
    every(game_room_record_rows, r => r.hp_a >= 0 and r.hp_a <= r.max_hp and r.hp_b >= 0 and r.hp_b <= r.max_hp),
    "Castle HP is always within 0..maxHp.")
  val at_most_eight_players: bool = rule(
    every(game_room_record_rows, r => r.p_team.keys().size() <= 8),
    "A room never holds more than 8 players.")
  val lobby_owner_is_a_player: bool = rule(
    every(game_room_record_rows, r => r.status != Lobby or (match r.owner {
      | Some(o) => r.p_team.keys().contains(o)
      | None => r.p_team.keys().size() == 0 })),
    "In the lobby the owner is a player, and an empty lobby has no owner.")
  val finished_has_an_outcome: bool = rule(
    every(game_room_record_rows, r => r.status != Finished
      or (r.end_reason == CastleDestroyed and r.winner == Some(TeamA) and r.hp_b == 0)
      or (r.end_reason == CastleDestroyed and r.winner == Some(TeamB) and r.hp_a == 0)
      or (r.end_reason == Abandoned and r.winner == None)),
    "A finished match has a winner whose enemy castle is at 0 HP, or was abandoned.")
  val castles_stand_during_play: bool = rule(
    every(game_room_record_rows, r => not(is_in_match(r.status)) or (r.hp_a > 0 and r.hp_b > 0)),
    "No match is in play with a destroyed castle.")
  val one_global_effect_in_range: bool = rule(
    every(game_room_record_rows, r => effect_ok(r.effect, r.effect_turns)),
    "At most one global effect, lasting 1..6 turns.")
  val effects_off_means_none: bool = rule(
    every(game_room_record_rows, r => r.effects_enabled or not(is_in_match(r.status))
      or (r.effect == NoEffect and r.mist_a_left == 0 and r.mist_b_left == 0)),
    "With effects disabled no weather, hazard or Arcane Mist is ever active in a match.")
  val arcane_mist_in_range: bool = rule(
    every(game_room_record_rows, r => mist_ok(r.mist_a_left, r.mist_a_used) and mist_ok(r.mist_b_left, r.mist_b_used)),
    "Arcane Mist lasts 0..4 turns, is used at most twice, and is active only after a use.")
  val lobby_is_clean: bool = rule(
    every(game_room_record_rows, r => r.status != Lobby or (r.ai_team == None and r.effect == NoEffect)),
    "A lobby has no AI team and no weather.")
  val skips_never_negative: bool = rule(
    every(game_room_record_rows, r => r.skip_a >= 0 and r.skip_b >= 0),
    "Queued skipped turns are never negative.")
  val one_shot_per_turn: bool = rule(
    every(game_room_record_rows, r => r.last_fired_turn <= r.turn_no),
    "A turn's one shot is recorded once and never ahead of the turn.")
  val turn_never_longer_than_a_minute: bool = rule(
    every(game_room_record_rows, r => r.status != ActiveTurn or between(r.turn_starts_at, r.turn_ends_at) <= milliseconds(60000)),
    "A turn lasts at most 60s (a dropped shooter's grace only shortens it).")
  val online_means_not_offline: bool = rule(
    every(game_room_record_rows, r => not(is_in_match(r.status)) or not(anyone_online(r.p_online)) or r.offline_since == None),
    "allOfflineSince is cleared while anyone is online.")

  // ── Transition invariants (before vs after, on every move) ──
  pure def shots_only_in_active_turn(before: Row, after: Row): bool = step_rule(
    after.last_fired_turn <= before.last_fired_turn or (before.status == ActiveTurn and after.last_fired_turn == before.turn_no),
    "A shot is only ever fired from ActiveTurn, and at most once for that turn.")
  pure def wind_constant_mid_match(before: Row, after: Row): bool = step_rule(
    (after.wind_x == before.wind_x and after.wind_y == before.wind_y)
      or before.status == MatchIntro or before.status == Finished or before.status == Lobby,
    "The match wind never changes mid-match.")
  pure def castles_never_heal_mid_match(before: Row, after: Row): bool = step_rule(
    not(is_in_match(before.status)) or before.status == MatchIntro or (after.hp_a <= before.hp_a and after.hp_b <= before.hp_b),
    "Castles never regain HP during a match.")
  pure def no_back_to_back_effect(before: Row, after: Row): bool = step_rule(
    not(is_in_match(before.status)) or before.status == MatchIntro
      or after.effect == NoEffect or after.effect == before.effect or before.effect != NoEffect or after.effect != before.last_global,
    "A global effect never comes straight back after it ended.")
  pure def ended_effect_is_remembered(before: Row, after: Row): bool = step_rule(
    not(is_in_match(before.status)) or before.status == MatchIntro
      or before.effect == NoEffect or after.effect == before.effect or after.last_global == before.effect,
    "An effect that ends is recorded as the last global effect.")
  pure def closed_is_final(before: Row, after: Row): bool = step_rule(
    before.status != Closed or after.status == Closed,
    "A closed room never reopens.")
}

// ─────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
// The app: its WASM module, its roles and its Cedar authorization statements (who may make which move / read what).
// ─────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
module castle_siege {
  import temper.* from "./temper"
  import leaderboard_record as leaderboard_record
  import lobby_record as lobby_record
  import game_room_record as game_room_record

  // The module's contract: the same shapes as game_room_record's EngineAsk and AnswerIn (Temper matches them by structure).
  type EngineIn = {
    kind: game_room_record::AskKind, now: Time, rng_state: int, map_seed: int, started_at: Time,
    p_team: User -> game_room_record::Team, p_online: User -> bool, p_joined: User -> int, ai_team: Opt[game_room_record::Team],
    effects_enabled: bool, wind_enabled: bool, castle_max_hp: int,
    hp_a: int, hp_b: int, max_hp: int, barricade_a: bool, barricade_b: bool,
    mist_a_left: int, mist_a_used: int, mist_b_left: int, mist_b_used: int,
    effect: game_room_record::GlobalEffect, effect_turns: int, effect_seed: int, last_global: game_room_record::GlobalEffect, last_sky: game_room_record::GlobalEffect,
    tornado_cd: int, sky_cd: int, wind_x: int, wind_y: int,
    turn_no: int, turn_team: game_room_record::Team, shooter: game_room_record::Shooter, cursor_a: int, cursor_b: int, skip_a: int, skip_b: int,
    weapon: game_room_record::Weapon, angle_milli: int, power_milli: int,
  }
  type EngineOut = {
    kind: game_room_record::AnswerKind, rng_state: int, match_id: str, map_seed: int, wind_x: int, wind_y: int,
    hp_a: int, hp_b: int, barricade_a: bool, barricade_b: bool,
    mist_a_left: int, mist_a_used: int, mist_b_left: int, mist_b_used: int,
    effect: game_room_record::GlobalEffect, effect_turns: int, effect_seed: int, last_global: game_room_record::GlobalEffect, last_sky: game_room_record::GlobalEffect,
    tornado_cd: int, sky_cd: int,
    next_team: game_room_record::Team, next_shooter: game_room_record::Shooter, cursor_a: int, cursor_b: int, skip_a: int, skip_b: int,
    winner: Opt[game_room_record::Team], dragon_hit: bool, exits: int, arrivals: int, lead: Millis,
    stat_hits: int, stat_crits: int, stat_damage: int,
    shot_weapon: game_room_record::Weapon, shot_angle: int, shot_power: int, shot_hit_team: Opt[game_room_record::Team], shot_hit_part: game_room_record::CastlePart,
    shot_miss: game_room_record::MissKind, shot_damage: int, shot_critical: bool, shot_proc: game_room_record::Proc, shot_barricade_team: Opt[game_room_record::Team],
    shot_last_stand_team: Opt[game_room_record::Team], shot_impact_x: int, shot_impact_y: int, shot_duration: int, shot_dragon_clock: int,
  }
  // castle_engine: pure Rust compiled to WASM (wasm32-wasip2), proved with Verus, run by wasmtime with a fuel limit.
  // It holds physics (fixed-point ballistics), bot (the AI's aim), weather (seeded effect dice) and turns (next-shooter
  // rotation). source_hash pins the exact source admission proved and compiled.
  pure val modules: List[ModuleDecl] = [
    { name: "castle_engine", source_hash: "5b32f64912838b05b733de2557a579ca08a8be2f3ea2aaf1caee930abbf492c4", form: PureModule, input: "EngineIn", answer: "EngineOut", constraints: [] },
  ]
  pure val roles: List[str] = ["owner"]
  pure val statements: List[Statement] = [
    // The app's maker (the platform grants "owner") may propose and deploy new versions.
    { decide: Permit, who: HasRole("owner"), what: ChangesOfApp(AppPropose), when: Always },
    { decide: Permit, who: HasRole("owner"), what: ChangesOfApp(AppDeploy), when: Always },
    { decide: Permit, who: HasRole("owner"), what: ChangesOfApp(AppGiveGrant), when: Always },
    { decide: Permit, who: HasRole("owner"), what: ChangesOfApp(AppTakeGrant), when: Always },
    // Any signed-in person may play. Each move's guard then decides (is it your turn? are you the owner? ...).
    { decide: Permit, who: CallerPerson, what: MovesOf({ record: "GameRoom", moves: [
        "open_room", "join", "join_team", "set_ready", "set_team_name", "set_match_config", "start_game", "shoot", "leave", "connect",
        "disconnect", "return_to_lobby", "match_rolled", "shot_resolved", "turn_advanced", "engine_failed", "intro_done", "ai_fire",
        "flight_landed", "settle_done", "retaliation_done", "beat_done", "turn_timeout", "abandon", "idle_cleanup"] }), when: Always },
    { decide: Permit, who: CallerPerson, what: MovesOf({ record: "Lobby", moves: ["upsert_room", "remove_room", "prune"] }), when: Always },
    { decide: Permit, who: CallerPerson, what: MovesOf({ record: "Leaderboard", moves: ["record_result"] }), when: Always },
    // Reads: any signed-in person may read rooms, the directory and the leaderboard (as in the old app).
    { decide: Permit, who: CallerPerson, what: ReadsOf({ record: "GameRoom", fields: AllFields }), when: Always },
    { decide: Permit, who: CallerPerson, what: ReadsOf({ record: "Lobby", fields: AllFields }), when: Always },
    { decide: Permit, who: CallerPerson, what: ReadsOf({ record: "Leaderboard", fields: AllFields }), when: Always },
  ]
}
