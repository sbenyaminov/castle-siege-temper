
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
