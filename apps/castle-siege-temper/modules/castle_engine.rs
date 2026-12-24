// castle_engine (Phase 1 placeholder): the pure module GameRoom asks for every random or physical outcome.
// Phase 2 replaces this body with the real engine (map, wind, ballistics, damage, effects, AI), ported from
// src/lib/games/castle-siege/*.ts. Answering None makes every engine call take the room's engine_failed path, which
// undoes the request: the state machine stays safe whatever the module does, and that is what Phase 1 verifies.
pub fn call(input: Input) -> Option<Answer> {
    let _asked = input;
    None
}
