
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
    { name: "castle_engine", source_hash: "4f8654795f797b6655628620a5006be23a80cf498d56bc1daabc49142a264bdd", form: PureModule, input: "EngineIn", answer: "EngineOut", constraints: [] },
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
