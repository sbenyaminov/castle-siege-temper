# Castle Siege on Temper: verified results (Dec 24, 2026)

| Check | Command | Result |
|---|---|---|
| Verus (castle_engine.rs) | tools/verus-module.sh | 110 verified, 0 errors |
| Admission (real WASM module) | DEV_UNPINNED=1 tools/admit.sh apps/castle-siege-temper/spec.qnt $PWD/.admit/castle | admitted, bundle 729b0b8e…; 8/8 Temper seeds passed (dev verdict: module_compile unpinned) |
| Differential parity TS vs Rust WASM | cd ../playground && node_modules/.bin/tsx ../castle-siege-temper/tools/parity/parity.ts 20000 1000 | shots 20000/20000 bit-exact; transitions 35827/35827 (1,335,440 fields, 1000 matches, 12,615 hazards rebuilt) |
| Live 2-player WebSocket test | tools/live/test-local.sh | 18/18 PASS, ~20 s; stack stopped after |
| UI | GET /apps/castle-siege/ui/ | 200 text/html; assets + sprites 200 |
| DST | tools/dst/run.sh 16 8 20 8 | see dst-summary.json: 16 worlds × 20 virtual h, 2,273,015 steps, 1,991 matches, 91,396 turns, 93,387 module calls (all answered), 273,191 invariant checks, 0 violations, replay trace hash identical, 325 s wall |
