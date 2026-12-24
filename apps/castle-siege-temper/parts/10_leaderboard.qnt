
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
