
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
