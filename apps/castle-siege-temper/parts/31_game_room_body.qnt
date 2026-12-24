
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
