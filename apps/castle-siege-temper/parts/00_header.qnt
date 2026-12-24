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
