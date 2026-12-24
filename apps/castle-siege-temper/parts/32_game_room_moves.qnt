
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
