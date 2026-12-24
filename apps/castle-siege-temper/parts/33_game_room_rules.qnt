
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
