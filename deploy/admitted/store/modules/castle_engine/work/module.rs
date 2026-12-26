#![allow(unused, non_camel_case_types, non_snake_case)]
extern crate alloc;
use alloc::string::String;
use alloc::vec::Vec;
use verus_builtin_macros::verus;

const PAGE: usize = 65536;
struct GrowsOnly;
static mut NEXT: usize = 0;
unsafe impl core::alloc::GlobalAlloc for GrowsOnly {
    unsafe fn alloc(&self, layout: core::alloc::Layout) -> *mut u8 {
        unsafe {
            if NEXT == 0 { NEXT = core::arch::wasm32::memory_size(0) * PAGE; }
            let at = aligned(NEXT, layout.align());
            let end = at + layout.size();
            let have = core::arch::wasm32::memory_size(0) * PAGE;
            if end > have && core::arch::wasm32::memory_grow(0, (end - have).div_ceil(PAGE)) == usize::MAX {
                return core::ptr::null_mut();
            }
            NEXT = end;
            at as *mut u8
        }
    }
    unsafe fn dealloc(&self, _: *mut u8, _: core::alloc::Layout) {}
}
#[global_allocator]
static ALLOCATOR: GrowsOnly = GrowsOnly;

unsafe fn take_room(size: usize, align: usize) -> *mut u8 {
    unsafe { alloc::alloc::alloc(core::alloc::Layout::from_size_align_unchecked(size.max(1), align)) }
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn cabi_realloc(_: *mut u8, _: usize, align: usize, size: usize) -> *mut u8 {
    unsafe { take_room(size, align) }
}

#[link(wasm_import_module = "$root")]
unsafe extern "C" {
    #[link_name = "debug-message"]
    fn the_debug_message(at: *const u8, length: usize) -> i32;
}

/// A debug message, which goes only to telemetry. It says whether the message was kept.
pub fn debug_message(message: &[u8]) -> bool {
    unsafe { the_debug_message(message.as_ptr(), message.len()) != 0 }
}

const fn aligned(at: usize, align: usize) -> usize { (at + align - 1) & !(align - 1) }
const fn largest(one: usize, other: usize) -> usize { if one > other { one } else { other } }

trait Crosses: Sized {
    const FLAT: usize;
    const ALIGN: usize;
    const SIZE: usize;
    unsafe fn from_flat(flat: &[u64]) -> Self;
    unsafe fn load(from: *const u8) -> Self;
    unsafe fn store(self, to: *mut u8);
}
impl Crosses for bool {
    const FLAT: usize = 1; const ALIGN: usize = 1; const SIZE: usize = 1;
    unsafe fn from_flat(flat: &[u64]) -> Self { flat[0] != 0 }
    unsafe fn load(from: *const u8) -> Self { unsafe { *from != 0 } }
    unsafe fn store(self, to: *mut u8) { unsafe { *to = self as u8; } }
}
impl Crosses for u8 {
    const FLAT: usize = 1; const ALIGN: usize = 1; const SIZE: usize = 1;
    unsafe fn from_flat(flat: &[u64]) -> Self { flat[0] as u8 }
    unsafe fn load(from: *const u8) -> Self { unsafe { *from } }
    unsafe fn store(self, to: *mut u8) { unsafe { *to = self; } }
}
impl Crosses for i64 {
    const FLAT: usize = 1; const ALIGN: usize = 8; const SIZE: usize = 8;
    unsafe fn from_flat(flat: &[u64]) -> Self { flat[0] as i64 }
    unsafe fn load(from: *const u8) -> Self { unsafe { (from as *const i64).read() } }
    unsafe fn store(self, to: *mut u8) { unsafe { (to as *mut i64).write(self); } }
}
impl Crosses for u64 {
    const FLAT: usize = 1; const ALIGN: usize = 8; const SIZE: usize = 8;
    unsafe fn from_flat(flat: &[u64]) -> Self { flat[0] }
    unsafe fn load(from: *const u8) -> Self { unsafe { (from as *const u64).read() } }
    unsafe fn store(self, to: *mut u8) { unsafe { (to as *mut u64).write(self); } }
}
impl Crosses for String {
    const FLAT: usize = 2; const ALIGN: usize = 4; const SIZE: usize = 8;
    unsafe fn from_flat(flat: &[u64]) -> Self {
        unsafe { String::from_utf8_unchecked(Vec::from_raw_parts(flat[0] as u32 as *mut u8, flat[1] as usize, flat[1] as usize)) }
    }
    unsafe fn load(from: *const u8) -> Self {
        unsafe {
            let (at, length) = ((from as *const u32).read(), (from.add(4) as *const u32).read());
            String::from_utf8_unchecked(Vec::from_raw_parts(at as *mut u8, length as usize, length as usize))
        }
    }
    unsafe fn store(self, to: *mut u8) {
        unsafe {
            let held = core::mem::ManuallyDrop::new(self);
            (to as *mut u32).write(held.as_ptr() as u32);
            (to.add(4) as *mut u32).write(held.len() as u32);
        }
    }
}
impl<T: Crosses> Crosses for Vec<T> {
    const FLAT: usize = 2; const ALIGN: usize = 4; const SIZE: usize = 8;
    unsafe fn from_flat(flat: &[u64]) -> Self {
        unsafe { load_items(flat[0] as u32 as *const u8, flat[1] as usize) }
    }
    unsafe fn load(from: *const u8) -> Self {
        unsafe { load_items((from as *const u32).read() as *const u8, (from.add(4) as *const u32).read() as usize) }
    }
    unsafe fn store(self, to: *mut u8) {
        unsafe {
            let length = self.len();
            let items = take_room(T::SIZE * length, T::ALIGN);
            for (at, item) in self.into_iter().enumerate() { item.store(items.add(at * T::SIZE)); }
            (to as *mut u32).write(items as u32);
            (to.add(4) as *mut u32).write(length as u32);
        }
    }
}
unsafe fn load_items<T: Crosses>(items: *const u8, length: usize) -> Vec<T> {
    let mut made = Vec::with_capacity(length);
    for at in 0..length { made.push(unsafe { T::load(items.add(at * T::SIZE)) }); }
    made
}
impl<T: Crosses, U: Crosses> Crosses for (T, U) {
    const FLAT: usize = T::FLAT + U::FLAT;
    const ALIGN: usize = largest(T::ALIGN, U::ALIGN);
    const SIZE: usize = aligned(aligned(T::SIZE, U::ALIGN) + U::SIZE, Self::ALIGN);
    unsafe fn from_flat(flat: &[u64]) -> Self { unsafe { (T::from_flat(flat), U::from_flat(&flat[T::FLAT..])) } }
    unsafe fn load(from: *const u8) -> Self { unsafe { (T::load(from), U::load(from.add(aligned(T::SIZE, U::ALIGN)))) } }
    unsafe fn store(self, to: *mut u8) { unsafe { self.0.store(to); self.1.store(to.add(aligned(T::SIZE, U::ALIGN))); } }
}
impl<T: Crosses> Crosses for Option<T> {
    const FLAT: usize = 1 + T::FLAT;
    const ALIGN: usize = T::ALIGN;
    const SIZE: usize = aligned(aligned(1, T::ALIGN) + T::SIZE, T::ALIGN);
    unsafe fn from_flat(flat: &[u64]) -> Self { unsafe { if flat[0] == 0 { None } else { Some(T::from_flat(&flat[1..])) } } }
    unsafe fn load(from: *const u8) -> Self { unsafe { if *from == 0 { None } else { Some(T::load(from.add(aligned(1, T::ALIGN)))) } } }
    unsafe fn store(self, to: *mut u8) {
        unsafe {
            match self {
                None => { *to = 0; }
                Some(held) => { *to = 1; held.store(to.add(aligned(1, T::ALIGN))); }
            }
        }
    }
}
verus! {
pub enum Input_kind {
    AskShot,
    AskStart,
    AskAiShot,
    AskAdvance,
}
pub enum Input_effect {
    Tornado,
    DarkMoon,
    NoEffect,
    BloodMoon,
    HeavyStorm,
    RiverDragon,
    LightningStorm,
}
pub enum Input_p_team_value {
    TeamA,
    TeamB,
}
pub enum Input_weapon {
    DragonStrike,
    BallistaArrow,
    ArcaneFireball,
    CatapultBoulder,
}
pub enum Input_ai_team_Some {
    TeamA,
    TeamB,
}
pub enum Input_ai_team {
    None,
    Some(Input_ai_team_Some),
}
pub enum Input_shooter {
    Bot,
    Human(String),
    NoShooter,
}
pub enum Input_last_sky {
    Tornado,
    DarkMoon,
    NoEffect,
    BloodMoon,
    HeavyStorm,
    RiverDragon,
    LightningStorm,
}
pub enum Input_turn_team {
    TeamA,
    TeamB,
}
pub enum Input_last_global {
    Tornado,
    DarkMoon,
    NoEffect,
    BloodMoon,
    HeavyStorm,
    RiverDragon,
    LightningStorm,
}
pub struct Input {
    pub now: i64,
    pub hp_a: i64,
    pub hp_b: i64,
    pub kind: Input_kind,
    pub effect: Input_effect,
    pub max_hp: i64,
    pub p_team: Vec<(String, Input_p_team_value)>,
    pub skip_a: i64,
    pub skip_b: i64,
    pub sky_cd: i64,
    pub weapon: Input_weapon,
    pub wind_x: i64,
    pub wind_y: i64,
    pub ai_team: Input_ai_team,
    pub shooter: Input_shooter,
    pub turn_no: i64,
    pub cursor_a: i64,
    pub cursor_b: i64,
    pub last_sky: Input_last_sky,
    pub map_seed: i64,
    pub p_joined: Vec<(String, i64)>,
    pub p_online: Vec<(String, bool)>,
    pub rng_state: i64,
    pub turn_team: Input_turn_team,
    pub started_at: i64,
    pub tornado_cd: i64,
    pub angle_milli: i64,
    pub barricade_a: bool,
    pub barricade_b: bool,
    pub effect_seed: i64,
    pub last_global: Input_last_global,
    pub mist_a_left: i64,
    pub mist_a_used: i64,
    pub mist_b_left: i64,
    pub mist_b_used: i64,
    pub power_milli: i64,
    pub effect_turns: i64,
    pub wind_enabled: bool,
    pub castle_max_hp: i64,
    pub effects_enabled: bool,
}
pub enum Answer_kind {
    Started,
    Advanced,
    Resolved,
}
pub enum Answer_effect {
    Tornado,
    DarkMoon,
    NoEffect,
    BloodMoon,
    HeavyStorm,
    RiverDragon,
    LightningStorm,
}
pub enum Answer_winner_Some {
    TeamA,
    TeamB,
}
pub enum Answer_winner {
    None,
    Some(Answer_winner_Some),
}
pub enum Answer_last_sky {
    Tornado,
    DarkMoon,
    NoEffect,
    BloodMoon,
    HeavyStorm,
    RiverDragon,
    LightningStorm,
}
pub enum Answer_next_team {
    TeamA,
    TeamB,
}
pub enum Answer_shot_miss {
    NoMiss,
    MissRiver,
    MissGround,
    MissOffmap,
    MissSpikes,
    MissTimeout,
    MissBarricade,
    MissDragonBlock,
}
pub enum Answer_shot_proc {
    NoProc,
    BurnProc,
    CritProc,
}
pub enum Answer_last_global {
    Tornado,
    DarkMoon,
    NoEffect,
    BloodMoon,
    HeavyStorm,
    RiverDragon,
    LightningStorm,
}
pub enum Answer_shot_weapon {
    DragonStrike,
    BallistaArrow,
    ArcaneFireball,
    CatapultBoulder,
}
pub enum Answer_next_shooter {
    Bot,
    Human(String),
    NoShooter,
}
pub enum Answer_shot_hit_part {
    Core,
    Roof,
    Tower,
    NoPart,
}
pub enum Answer_shot_hit_team_Some {
    TeamA,
    TeamB,
}
pub enum Answer_shot_hit_team {
    None,
    Some(Answer_shot_hit_team_Some),
}
pub enum Answer_shot_barricade_team_Some {
    TeamA,
    TeamB,
}
pub enum Answer_shot_barricade_team {
    None,
    Some(Answer_shot_barricade_team_Some),
}
pub enum Answer_shot_last_stand_team_Some {
    TeamA,
    TeamB,
}
pub enum Answer_shot_last_stand_team {
    None,
    Some(Answer_shot_last_stand_team_Some),
}
pub struct Answer {
    pub hp_a: i64,
    pub hp_b: i64,
    pub kind: Answer_kind,
    pub lead: u64,
    pub exits: i64,
    pub effect: Answer_effect,
    pub skip_a: i64,
    pub skip_b: i64,
    pub sky_cd: i64,
    pub wind_x: i64,
    pub wind_y: i64,
    pub winner: Answer_winner,
    pub arrivals: i64,
    pub cursor_a: i64,
    pub cursor_b: i64,
    pub last_sky: Answer_last_sky,
    pub map_seed: i64,
    pub match_id: String,
    pub next_team: Answer_next_team,
    pub rng_state: i64,
    pub shot_miss: Answer_shot_miss,
    pub shot_proc: Answer_shot_proc,
    pub stat_hits: i64,
    pub dragon_hit: bool,
    pub shot_angle: i64,
    pub shot_power: i64,
    pub stat_crits: i64,
    pub tornado_cd: i64,
    pub barricade_a: bool,
    pub barricade_b: bool,
    pub effect_seed: i64,
    pub last_global: Answer_last_global,
    pub mist_a_left: i64,
    pub mist_a_used: i64,
    pub mist_b_left: i64,
    pub mist_b_used: i64,
    pub shot_damage: i64,
    pub shot_weapon: Answer_shot_weapon,
    pub stat_damage: i64,
    pub effect_turns: i64,
    pub next_shooter: Answer_next_shooter,
    pub shot_critical: bool,
    pub shot_duration: i64,
    pub shot_hit_part: Answer_shot_hit_part,
    pub shot_hit_team: Answer_shot_hit_team,
    pub shot_impact_x: i64,
    pub shot_impact_y: i64,
    pub shot_dragon_clock: i64,
    pub shot_barricade_team: Answer_shot_barricade_team,
    pub shot_last_stand_team: Answer_shot_last_stand_team,
}
pub mod module_source {
use super::*;
// ═══════════════════════════════════════════════════════════════════════════════════════════════════════════════════
// castle_engine: the pure Rust function GameRoom asks for every random or physical outcome of Castle Siege.
//
// WHAT IS THIS FILE?  Temper compiles it to WebAssembly (WASM: a tiny sandboxed bytecode, no files/network/clock) and
// runs it whenever spec.qnt says RunModule({ mod: "castle_engine", ... }). The ONE entry point is at the bottom:
//     pub fn call(input: Input) -> Option<Answer>
// "Input" (what the room asks) and "Answer" (what we reply) are GENERATED by Temper from spec.qnt's EngineAsk/AnswerIn,
// so the Quint spec and this Rust can never disagree on a field name or type. Answering None = "I failed": the room's
// engine_failed move undoes the request. Whatever we answer, the Quint guard of the move that takes it (match_rolled /
// shot_resolved / turn_advanced) re-checks it before anything commits, so a bug here can be REFUSED, never commit.
//
// RUST IN 30 SECONDS (for a TypeScript reader):
//   let x = 1;           an immutable binding (const)          let mut x = 1;   a mutable one (let)
//   f64 / i64 / u32      64-bit float / signed int / unsigned 32-bit int (no implicit conversions: write "as f64")
//   pub struct P { .. }  a plain record type                   impl P { fn m(&mut self) }  methods on it
//   &x / &mut x          borrow x read-only / writable (no copying, no GC)
//   Option<T>            Some(value) or None (like T | null, but the compiler forces you to handle None)
//   match v { A => .., B => .. }   an exhaustive switch
//
// VERUS: Temper's admission runs the Verus verifier over THIS EXACT SOURCE before the app may deploy. Verus proves,
// for every possible input, that the code never panics: no integer overflow, no out-of-bounds Vec index, no division
// by zero, every while-loop terminates ("decreases" names a number that shrinks each iteration). Lines such as
//     ensures r >= 0            a postcondition Verus PROVES (a promise to every caller)
//     requires a <= b           a precondition every caller must prove before calling
//     spec fn                   a pure logical function that exists only for proofs (erased from the .wasm)
// are read only by Verus; the compiled WASM never sees them. The contract we prove for call() is answer_in_contract:
// every answer has HP >= 0, effect turns 1..6, Arcane Mist in range, <= 3 exits/arrivals, a flight <= 20 s, one shot's
// stats... exactly the bounds the Quint guards demand, so the engine can never even ask for an illegal commit.
//
// FLOATS: the original TypeScript engine (physics.ts, world-map.ts, weapons.ts, ai.ts, reducer.ts) uses JS numbers,
// which ARE IEEE-754 f64. So we port it with f64 too and reproduce JS semantics exactly (Math.round, Math.imul, V8's
// Math.hypot), which gives bit-for-bit the same trajectories as the old server (see tools/parity). Temper lets a module
// call f64's own functions (sin, cos, atan2, sqrt, floor) as "opaque": Verus assumes nothing about their value, and
// WebAssembly guarantees the same bits on every node. Integers cross the boundary in FIXED POINT: angles, power and
// wind are 1/1000 units (angle_milli = 45000 means 45.000 degrees), impact points 1/1000 px, times whole ms.
// ═══════════════════════════════════════════════════════════════════════════════════════════════════════════════════

// ── JS-compatible number helpers ────────────────────────────────────────────────────────────────────────────────

pub fn pi() -> f64 { 3.141592653589793 }
/// The physics step: 1/60 s (JS: const DT = 1 / 60).
pub fn dt() -> f64 { 1.0 / 60.0 }
pub fn fmax(a: f64, b: f64) -> f64 { if a > b { a } else { b } }
pub fn fmin(a: f64, b: f64) -> f64 { if a < b { a } else { b } }
/// (Verus has no unary minus on floats, so negation is written as a multiplication by -1, which is bit-identical.)
pub fn neg(a: f64) -> f64 { (0.0 - 1.0) * a }
pub fn fabs(a: f64) -> f64 { if a < 0.0 { neg(a) } else { a } }
/// JS Math.round: halves round UP (toward +infinity), unlike Rust's round() which rounds halves away from zero.
pub fn js_round(x: f64) -> f64 {
    let f = x.floor();
    if x - f >= 0.5 { f + 1.0 } else { f }
}
/// V8's Math.hypot, step for step (max-scaled Kahan sum, then sqrt), so distances match the old server's bits.
pub fn hypot2(a: f64, b: f64) -> f64 {
    let x = fabs(a);
    let y = fabs(b);
    let m = fmax(x, y);
    if m == 0.0 { return 0.0; }
    let mut sum = 0.0f64;
    let mut comp = 0.0f64;
    let n1 = x / m;
    let s1 = n1 * n1 - comp;
    let p1 = sum + s1;
    comp = (p1 - sum) - s1;
    sum = p1;
    let n2 = y / m;
    let s2 = n2 * n2 - comp;
    let p2 = sum + s2;
    sum = p2;
    sum.sqrt() * m
}
/// JS "n | 0" (ToInt32) of a whole number, as the u32 bits Math.imul works on.
pub fn to_u32_bits(r: f64) -> u32 {
    let wide = r as i64;          // saturating float -> int cast (Rust's "as"), exact for our magnitudes
    let low = wide as i32;        // keep the low 32 bits, two's complement, exactly like ToInt32
    low as u32
}

// ── The seeded random number generator (clock.ts mulberry32) ────────────────────────────────────────────────────
// The room persists rng_state (a u32) so every random outcome is a pure function of the room: replayable and
// identical on every node. wrapping_add / wrapping_mul are JS's ">>> 0" and Math.imul: arithmetic modulo 2^32.

pub struct Rng { pub state: u32 }

impl Rng {
    /// A value in [0, 1), advancing the state.
    pub fn next(&mut self) -> f64 {
        let n = self.state.wrapping_add(0x6d2b79f5u32);
        self.state = n;
        let mut t = n;
        t = (t ^ (t >> 15u32)).wrapping_mul(t | 1u32);
        t = t ^ t.wrapping_add((t ^ (t >> 7u32)).wrapping_mul(t | 61u32));
        let v = t ^ (t >> 14u32);
        (v as f64) / 4294967296.0
    }
    /// A whole number in [lo, hi] (Rng.int), as f64 like JS.
    pub fn int(&mut self, lo: f64, hi: f64) -> f64 {
        lo + (self.next() * (hi - lo + 1.0)).floor()
    }
}

// ── The world (world-map.ts): terrain, rivers, castles, all from one seed ──────────────────────────────────────

pub fn world_w() -> f64 { 2800.0 }
pub fn world_h() -> f64 { 580.0 }
pub fn river_x0() -> f64 { 1230.0 }
pub fn river_x1() -> f64 { 1570.0 }
pub fn river_surface() -> f64 { 506.0 }
pub fn river_bed() -> f64 { 560.0 }
pub fn bank_y() -> f64 { 492.0 }
pub fn river_center() -> f64 { (river_x0() + river_x1()) / 2.0 }

pub struct Rect { pub x: f64, pub y: f64, pub w: f64, pub h: f64 }
pub fn rect(x: f64, y: f64, w: f64, h: f64) -> Rect { Rect { x, y, w, h } }

/// Distance from a point to a rect's nearest edge (0 inside), world-map.ts distanceToRect.
pub fn distance_to_rect(r: &Rect, px: f64, py: f64) -> f64 {
    let dx = fmax(fmax(r.x - px, 0.0), px - (r.x + r.w));
    let dy = fmax(fmax(r.y - py, 0.0), py - (r.y + r.h));
    hypot2(dx, dy)
}

/// One side's per-match variation (all whole numbers): hill height, castle inset, ridge bump.
pub struct SideCfg { pub plateau_y: f64, pub inset: f64, pub ridge: f64 }
pub struct MapCfg { pub seed: u32, pub a: SideCfg, pub b: SideCfg }

/// mapFromSeed: A's three dice, then B's.
pub fn map_from_seed(seed: u32) -> MapCfg {
    let mut rng = Rng { state: seed };
    let a_p = 370.0 + rng.int(-100.0, 100.0);
    let a_i = 220.0 + rng.int(-70.0, 70.0);
    let a_r = rng.int(-80.0, 80.0);
    let b_p = 370.0 + rng.int(-100.0, 100.0);
    let b_i = 220.0 + rng.int(-70.0, 70.0);
    let b_r = rng.int(-80.0, 80.0);
    MapCfg { seed, a: SideCfg { plateau_y: a_p, inset: a_i, ridge: a_r }, b: SideCfg { plateau_y: b_p, inset: b_i, ridge: b_r } }
}

pub fn tower_w() -> f64 { 72.0 }
pub fn castle_w() -> f64 { 72.0 * 2.0 + 100.0 }

/// A castle's exact hitboxes (castleFor). team 0 = A (west, shoots east), 1 = B (east, shoots west).
pub struct Castle {
    pub front_tower: Rect, pub back_tower: Rect, pub front_roof: Rect, pub back_roof: Rect, pub core: Rect,
    pub barricade: Rect, pub bounds: Rect, pub ox: f64, pub oy: f64, pub dir: f64,
}

pub fn castle_for(team: u8, side: &SideCfg) -> Castle {
    let p = side.plateau_y;
    let outer_x = if team == 0 { side.inset } else { world_w() - side.inset - castle_w() };
    let back_x = if team == 0 { outer_x } else { outer_x + 100.0 + tower_w() };
    let core_x = outer_x + tower_w();
    let front_x = if team == 0 { outer_x + tower_w() + 100.0 } else { outer_x };
    let tower_top = p - 170.0;
    let roof_top = tower_top - 40.0;
    let sign = if team == 0 { 1.0 } else { -1.0 };
    Castle {
        back_roof: rect(back_x, roof_top, tower_w(), 40.0),
        front_roof: rect(front_x, roof_top, tower_w(), 40.0),
        back_tower: rect(back_x, tower_top, tower_w(), 170.0),
        front_tower: rect(front_x, tower_top, tower_w(), 170.0),
        core: rect(core_x, p - 104.0, 100.0, 104.0),
        // The single launch point: the front tower's ranger perch.
        ox: front_x + tower_w() / 2.0 + sign * 10.0,
        oy: tower_top + 14.0,
        barricade: if team == 0 { rect(front_x + tower_w(), p - 44.0, 22.0, 44.0) } else { rect(front_x - 22.0, p - 44.0, 22.0, 44.0) },
        bounds: rect(outer_x, roof_top, castle_w(), p - roof_top),
        dir: sign,
    }
}

/// Hill profile measured from a team's own map edge (hillY).
pub fn hill_y(d: f64, side: &SideCfg, seed: u32, is_b: bool) -> f64 {
    let plateau_end = side.inset + castle_w() + 70.0;
    if d <= plateau_end { return side.plateau_y; }
    if d < river_x0() {
        let t = (d - plateau_end) / (river_x0() - plateau_end);
        let knoll1 = (t * pi()).sin() * (18.0 + side.ridge);
        let h: u32 = seed ^ (if is_b { 0x9e3779b9u32 } else { 0x85ebca6bu32 });
        let wave_amp = 14.0 + ((h % 29u32) as f64);
        let wave_phase = ((((h >> 8u32) & 0xffu32) as f64) / 255.0) * pi() * 2.0;
        let knoll2 = (t * pi() * 2.0 + wave_phase).sin() * wave_amp * (t * pi()).sin();
        let smooth = t * t * (3.0 - 2.0 * t);
        let raw = side.plateau_y + (bank_y() - side.plateau_y) * smooth - knoll1 - knoll2;
        let hi_cap = fmin(side.plateau_y, bank_y()) - 65.0;
        let lo_cap = bank_y() + 6.0;
        return fmin(lo_cap, fmax(hi_cap, raw));
    }
    river_bed()
}

pub fn terrain_y(map: &MapCfg, x: f64) -> f64 {
    let cx = fmin(fmax(x, 0.0), world_w());
    if cx <= world_w() / 2.0 { hill_y(cx, &map.a, map.seed, false) } else { hill_y(world_w() - cx, &map.b, map.seed, true) }
}

// ── Wind (windVectorForMatch): one constant vector per match, in 1/1000 px/s² ───────────────────────────────────

/// Returns (wind_x_milli, wind_y_milli). JS rounded each component to 1/1000 (round3), so milli units are lossless.
pub fn wind_for_match(seed: u32) -> (i64, i64) {
    let mut rng = Rng { state: seed ^ 0x5bd1e995u32 };
    let _discard = rng.next();
    let angle = rng.next() * pi() * 2.0;
    let mph = rng.int(1.0, 15.0);
    let a = mph * 4.0;
    let x = js_round(angle.cos() * a * 1000.0);
    let y = js_round(angle.sin() * a * 1000.0);
    (x as i64, y as i64)
}

// ── Hazards: the river tornado and the River Dragon, rebuilt from effect_seed ───────────────────────────────────
// The old server drew these from the room's RNG and stored the whole object. The Temper row stores just effect_seed =
// the RNG state at the moment of the draw; rebuilding from it gives the IDENTICAL numbers (and clients do the same).

pub struct Vortex { pub x: f64, pub top_y: f64, pub bottom_y: f64, pub radius: f64, pub spin: f64, pub seed: f64 }
pub struct Dragon {
    pub x: f64, pub y: f64, pub radius: f64, pub amp_x: f64, pub amp_y: f64,
    pub freq_x: f64, pub freq_y: f64, pub phase_x: f64, pub phase_y: f64,
}
pub struct Bubble { pub x: f64, pub y: f64, pub r: f64 }

/// makeVortex: spin, a legacy jitter draw, radius, lift, push, hash seed (lift/push are drawn but unused by physics).
pub fn make_vortex(rng: &mut Rng) -> Vortex {
    let spin = if rng.next() < 0.5 { -1.0 } else { 1.0 };
    let _jitter = rng.int(-90.0, 90.0);
    let radius = rng.int(110.0, 130.0);
    let _lift = rng.int(700.0, 1200.0);
    let _push = rng.int(260.0, 520.0);
    let seed = rng.int(0.0, 2147483647.0);
    Vortex { x: river_center(), top_y: -40.0, bottom_y: river_surface(), radius, spin, seed }
}

pub fn make_dragon(rng: &mut Rng) -> Dragon {
    let _jitter = rng.int(-260.0, 260.0);
    let raw_y = rng.int(150.0, 300.0);
    let radius = rng.int(42.0, 64.0);
    let amp_x = rng.int(65.0, 95.0);
    let amp_y = rng.int(90.0, 125.0);
    let freq_x = 0.9 + rng.next() * 0.35;
    let freq_y = 1.6 + rng.next() * 0.5;
    let phase_x = rng.next() * pi() * 2.0;
    let phase_y = rng.next() * pi() * 2.0;
    Dragon { x: river_center(), y: fmin(225.0, fmax(165.0, raw_y - 30.0)), radius, amp_x, amp_y, freq_x, freq_y, phase_x, phase_y }
}

/// makeLightningBubbles: 4..=6 sky lightning orbs over the valley ([680, 2120] x [70, 385]), spaced |dx|>=125 & dist>=155.
pub fn make_lightning_bubbles(rng: &mut Rng) -> (res: Vec<Bubble>)
    ensures res@.len() <= 6,
{
    let raw_count = 4.0 + (rng.next() * 3.0).floor();
    let count_i = raw_count as i64;
    let count: usize = if count_i < 4 { 4 } else if count_i > 6 { 6 } else { count_i as usize };
    let mut bubbles: Vec<Bubble> = Vec::new();
    let mut i: usize = 0;
    while i < count
        invariant bubbles@.len() == i, i <= count, count <= 6,
        decreases count - i
    {
        let mut placed = false;
        let mut bx = 0.0f64;
        let mut by = 0.0f64;
        let mut attempt: u8 = 0;
        while attempt < 40 && !placed decreases 40 - attempt {
            let cx = 680.0 + rng.next() * 1440.0;
            let cy = 70.0 + rng.next() * 315.0;
            let mut ok = true;
            let mut k: usize = 0;
            while k < bubbles.len() && ok decreases bubbles.len() - k {
                let dx = cx - bubbles[k].x;
                let dy = cy - bubbles[k].y;
                if fabs(dx) < 125.0 || dx * dx + dy * dy < 155.0 * 155.0 {
                    ok = false;
                }
                k = k + 1;
            }
            if ok {
                bx = cx;
                by = cy;
                placed = true;
            }
            attempt = attempt + 1;
        }
        if !placed {
            let denom = if count > 1 { (count - 1) as f64 } else { 1.0 };
            bx = 710.0 + ((i as f64) / denom) * 1380.0;
            by = 85.0 + (((i * 67) % 280) as f64);
        }
        bubbles.push(Bubble { x: js_round(bx), y: js_round(by), r: 28.0 });
        i = i + 1;
    }
    bubbles
}

pub fn funnel_half_width(v: &Vortex, y: f64) -> f64 {
    let span = fmax(1.0, v.bottom_y - v.top_y);
    let up = 1.0 - fmin(1.0, fmax(0.0, (y - v.top_y) / span));
    v.radius * (0.7 + (1.55 - 0.7) * up)
}

pub fn in_vortex(v: &Vortex, x: f64, y: f64) -> bool {
    y >= v.top_y && y <= v.bottom_y && fabs(x - v.x) <= funnel_half_width(v, y)
}

/// Where the patrolling dragon is at dragon-clock time clock_ms.
pub fn dragon_at(d: &Dragon, clock_ms: f64) -> (f64, f64) {
    let t = clock_ms / 1000.0;
    (d.x + (t * d.freq_x + d.phase_x).sin() * d.amp_x, d.y + (t * d.freq_y + d.phase_y).sin() * d.amp_y)
}

// ── Weapons (weapons.ts) ────────────────────────────────────────────────────────────────────────────────────────
// weapon codes: 0 Ballista Arrow, 1 Catapult Boulder, 2 Arcane Fireball, 3 Summon Dragon (dragon_strike)

pub struct WeaponDef {
    pub min_speed: f64, pub max_speed: f64, pub gravity_scale: f64, pub mass: f64, pub base_damage: f64,
    pub splash: f64, pub radius: f64, pub storm_drag: f64,
}

pub fn weapon_def(w: u8) -> WeaponDef {
    if w == 0 { WeaponDef { min_speed: 560.0, max_speed: 1560.0, gravity_scale: 0.55, mass: 4.0, base_damage: 26.0, splash: 0.0, radius: 3.0, storm_drag: 0.5 } }
    else if w == 1 { WeaponDef { min_speed: 500.0, max_speed: 1500.0, gravity_scale: 1.1, mass: 90.0, base_damage: 44.0, splash: 0.0, radius: 12.0, storm_drag: 0.05 } }
    else if w == 2 { WeaponDef { min_speed: 520.0, max_speed: 1320.0, gravity_scale: 0.8, mass: 10.0, base_damage: 32.0, splash: 24.0, radius: 8.0, storm_drag: 0.22 } }
    else { WeaponDef { min_speed: 700.0, max_speed: 1600.0, gravity_scale: 0.9, mass: 24.0, base_damage: 80.0, splash: 10.0, radius: 7.0, storm_drag: 0.18 } }
}

/// Wind pushes light shots harder: sqrt(4 kg / mass), rounded to 1/1000 (windAccelFactor).
pub fn wind_factor(mass: f64) -> f64 { js_round((4.0 / fmax(4.0, mass)).sqrt() * 1000.0) / 1000.0 }

pub fn lightning_mult(hits: u8) -> f64 {
    if hits == 0 { 1.0 }
    else if hits == 1 { 2.0 }
    else if hits == 2 { 4.0 }
    else if hits == 3 { 8.0 }
    else if hits == 4 { 16.0 }
    else if hits == 5 { 32.0 }
    else { 64.0 }
}

pub fn moonshot_mult(air_sec: f64) -> f64 {
    if air_sec <= 1.5 { 1.0 } else { fmin(2.5, 1.0 + (air_sec - 1.5) * 0.25) }
}

/// Zone damage: base × (proc 1.25) × (tornado 2) × (2^lightning_hits) × moonshot_mult(air_sec) × (tower 0.60 | roof 1.0 | core 2.0), rounded. part: 1 tower 2 roof 3 core.
pub fn damage_for(w: u8, part: u8, proc_: bool, tornado: bool, lightning_hits: u8, air_sec: f64) -> (d: i64)
    ensures 0 <= d <= 10000,
{
    let def = weapon_def(w);
    let mult = if part == 1 { 0.60 } else if part == 2 { 1.0 } else { 2.0 };
    let v = js_round(def.base_damage * (if proc_ { 1.25 } else { 1.0 }) * (if tornado { 2.0 } else { 1.0 }) * lightning_mult(lightning_hits) * moonshot_mult(air_sec) * mult);
    let d = v as i64;
    // Verus cannot reason about float values, so we clamp to the range the proof promises.
    if d < 0 { 0 } else if d > 10000 { 10000 } else { d }
}

// ── The projectile simulation (physics.ts simulateShot) ─────────────────────────────────────────────────────────

/// sky codes: 0 clear, 1 Blood Moon (anti-gravity -0.90×), 2 Dark Moon (1.55×), 3 Heavy Storm (air drag), 4 Lightning Storm (sky bubbles)
pub struct ShotIn {
    pub team: u8, pub weapon: u8, pub angle: f64, pub power: f64, pub wind: f64, pub wind_y: f64,
    pub vortex: Option<Vortex>, pub dragon: Option<Dragon>, pub sky: u8, pub bubbles: Vec<Bubble>, pub clock_ms: f64, pub bar_a: bool, pub bar_b: bool,
}

/// miss codes: 0 none (a hit), 1 ground, 2 river, 3 spikes, 4 offmap, 5 timeout, 6 dragon_block, 7 barricade
/// part codes: 0 none, 1 tower, 2 roof, 3 core.   team codes: 0 A, 1 B, 2 nobody.
pub struct ShotOut {
    pub hit_team: u8, pub part: u8, pub miss: u8, pub barricade_team: u8,
    pub impact_x: f64, pub impact_y: f64, pub duration_ms: f64, pub captured: bool, pub lightning_hits: u8, pub air_sec: f64,
}

pub fn other(t: u8) -> u8 { if t == 0 { 1 } else { 0 } }

/// Pure deterministic hash to [0, 1) of a seed and the quantized entry state (hash01): Math.imul as wrapping_mul.
pub fn hash01(seed: f64, x: f64, y: f64, vx: f64, vy: f64, salt: u32) -> f64 {
    let mut h: u32 = to_u32_bits(seed) ^ (salt.wrapping_add(1u32)).wrapping_mul(0x9e3779b1u32);
    h = (h ^ to_u32_bits(js_round(x * 16.0))).wrapping_mul(0x85ebca6bu32);
    h = h ^ (h >> 13u32);
    h = (h ^ to_u32_bits(js_round(y * 16.0))).wrapping_mul(0x85ebca6bu32);
    h = h ^ (h >> 13u32);
    h = (h ^ to_u32_bits(js_round(vx * 16.0))).wrapping_mul(0x85ebca6bu32);
    h = h ^ (h >> 13u32);
    h = (h ^ to_u32_bits(js_round(vy * 16.0))).wrapping_mul(0x85ebca6bu32);
    h = h ^ (h >> 13u32);
    h = (h ^ (h >> 16u32)).wrapping_mul(0x7feb352du32);
    h = h ^ (h >> 15u32);
    (h as f64) / 4294967296.0
}

/// A tornado capture (planSwirl): orbit the funnel axis 1, 1.5 or 2 loops, then slingshot FORWARD at 0..5° up, 1.2–1.3×.
pub struct Swirl {
    pub axis_x: f64, pub y0: f64, pub y1: f64, pub r0: f64, pub radius: f64, pub theta0: f64, pub loops: f64,
    pub spin: f64, pub steps: f64, pub eject_vx: f64, pub eject_vy: f64,
}

pub fn plan_swirl(v: &Vortex, x: f64, y: f64, vx: f64, vy: f64, team: u8) -> Swirl {
    let steps = js_round(33.0 + (51.0 - 33.0) * hash01(v.seed, x, y, vx, vy, 11));
    let dx = x - v.x;
    let rise = 70.0 + 60.0 * hash01(v.seed, x, y, vx, vy, 14);
    let y0 = y;
    let y1 = fmax(120.0, y0 - rise);
    let radius = fmax(24.0, funnel_half_width(v, (y0 + y1) / 2.0) * (0.78 + (0.92 - 0.78) * hash01(v.seed, x, y, vx, vy, 13)));
    let r0 = fmin(radius * 1.25, fabs(dx));
    let speed_in = hypot2(vx, vy);
    let forward = if team == 0 { 1.0 } else { -1.0 };
    let up_deg = 0.0 + (5.0 - 0.0) * hash01(v.seed, x, y, vx, vy, 17);
    let up = (up_deg * pi()) / 180.0;
    let exit_angle = neg(up.sin()).atan2(forward * up.cos());
    let boosted = speed_in * (1.2 + (1.3 - 1.2) * hash01(v.seed, x, y, vx, vy, 15));
    let speed = fmax(speed_in * 1.05, fmin(2000.0, fmax(420.0, boosted)));
    let eject_vx = exit_angle.cos() * speed;
    let eject_vy = exit_angle.sin() * speed;
    let hdir = if fabs(eject_vx) > 0.000001 { if eject_vx > 0.0 { 1.0 } else { -1.0 } } else { forward };
    let entry_side = if dx >= 0.0 { 1.0 } else { -1.0 };
    let loops = if entry_side == hdir { if hash01(v.seed, x, y, vx, vy, 12) < 0.5 { 1.0 } else { 2.0 } } else { 1.5 };
    Swirl { axis_x: v.x, y0, y1, r0, radius, theta0: entry_side * (pi() / 2.0), loops, spin: v.spin, steps, eject_vx, eject_vy }
}

/// Position on the swirl after k of its steps (swirlPoint).
pub fn swirl_point(sw: &Swirl, k: f64) -> (f64, f64) {
    let u = fmin(1.0, fmax(0.0, k / sw.steps));
    let ease = u * u * (3.0 - 2.0 * u);
    let theta = sw.theta0 + sw.spin * pi() * 2.0 * sw.loops * u;
    let pull = fmin(1.0, u / 0.2);
    let r = sw.r0 + (sw.radius - sw.r0) * pull * pull * (3.0 - 2.0 * pull);
    let depth = theta.cos();
    (sw.axis_x + r * theta.sin(), sw.y0 + (sw.y1 - sw.y0) * ease + 0.22 * r * depth)
}

/// Distance to a hit zone (zoneDistance: avoids the sqrt when one axis is already inside).
pub fn zone_distance(r: &Rect, px: f64, py: f64) -> f64 {
    let dx = fmax(fmax(r.x - px, 0.0), px - (r.x + r.w));
    let dy = fmax(fmax(r.y - py, 0.0), py - (r.y + r.h));
    if dx == 0.0 { dy } else if dy == 0.0 { dx } else { (dx * dx + dy * dy).sqrt() }
}

/// Which zone of this castle (if any) is within reach of the point (castleHit). Returns the part code (0 = none).
pub fn castle_hit(c: &Castle, px: f64, py: f64, reach: f64) -> u8 {
    let b = &c.bounds;
    if px < b.x - reach || px > b.x + b.w + reach || py < b.y - reach || py > b.y + b.h + reach { return 0; }
    let core = &c.core;
    let in_courtyard = px >= core.x && px <= core.x + core.w && py <= core.y + core.h;
    let mut best: u8 = 0;
    let mut best_d = 1.0e300f64;
    let mut d = zone_distance(core, px, py);
    if d <= reach { best_d = d; best = 3; }
    d = zone_distance(&c.front_roof, px, py);
    if d <= reach && d < best_d && !(in_courtyard && d > 0.0) { best_d = d; best = 2; }
    d = zone_distance(&c.back_roof, px, py);
    if d <= reach && d < best_d && !(in_courtyard && d > 0.0) { best_d = d; best = 2; }
    d = zone_distance(&c.front_tower, px, py);
    if d <= reach && d < best_d && !(in_courtyard && d > 0.0) { best_d = d; best = 1; }
    d = zone_distance(&c.back_tower, px, py);
    if d <= reach && d < best_d && !(in_courtyard && d > 0.0) { best = 1; }
    best
}

/// What the projectile collides with at (px, py) on step i (collide). Returns (hit_team, part, miss, barricade_team),
/// or None while it flies on. Only the ENEMY castle can be hit unless a tornado ricochet sent the shot back.
pub fn collide(map: &MapCfg, ca: &Castle, cb: &Castle, s: &ShotIn, px: f64, py: f64, deflected: bool, i: f64) -> Option<(u8, u8, u8, u8)> {
    let w = weapon_def(s.weapon);
    let enemy_t = other(s.team);
    let enemy = if enemy_t == 0 { ca } else { cb };
    let own = if s.team == 0 { ca } else { cb };
    let reach = w.radius + w.splash;
    let eh = castle_hit(enemy, px, py, reach);
    if eh != 0 { return Some((enemy_t, eh, 0, 2)); }
    if deflected {
        let oh = castle_hit(own, px, py, reach);
        if oh != 0 { return Some((s.team, oh, 0, 2)); }
    }
    let enemy_bar = if enemy_t == 0 { s.bar_a } else { s.bar_b };
    let own_bar = if s.team == 0 { s.bar_a } else { s.bar_b };
    if enemy_bar && distance_to_rect(&enemy.barricade, px, py) <= w.radius { return Some((2, 0, 7, enemy_t)); }
    if deflected && own_bar && distance_to_rect(&own.barricade, px, py) <= w.radius { return Some((2, 0, 7, s.team)); }
    match &s.dragon {
        Some(d) => {
            if s.weapon != 3 {
                let (dx, dy) = dragon_at(d, s.clock_ms + i * dt() * 1000.0);
                if hypot2(px - dx, py - dy) <= d.radius + w.radius { return Some((2, 0, 6, 2)); }
            }
        }
        None => {}
    }
    if px < 0.0 || px > world_w() || py > world_h() { return Some((2, 0, 4, 2)); }
    if px >= river_x0() && px <= river_x1() && py >= river_surface() { return Some((2, 0, 2, 2)); }
    let spike_l = rect(river_x0() - 60.0, bank_y() - 22.0, 60.0, 40.0);
    let spike_r = rect(river_x1(), bank_y() - 22.0, 60.0, 40.0);
    if distance_to_rect(&spike_l, px, py) <= w.radius { return Some((2, 0, 3, 2)); }
    if distance_to_rect(&spike_r, px, py) <= w.radius { return Some((2, 0, 3, 2)); }
    if py >= terrain_y(map, px) { return Some((2, 0, 1, 2)); }
    None
}

/// THE authoritative shot resolver (simulateShot): fixed 1/60 s steps, exact constant-acceleration kinematics,
/// at most 720 steps (12 s). The for-loop has a fixed bound, so Verus knows it terminates.
pub fn simulate_shot(map: &MapCfg, s: &ShotIn) -> ShotOut {
    let ca = castle_for(0, &map.a);
    let cb = castle_for(1, &map.b);
    let w = weapon_def(s.weapon);
    let me = if s.team == 0 { &ca } else { &cb };
    // launchState: forward hemisphere only (cos >= 0), speed linear in power.
    let power = fmin(fmax(s.power, 0.0), 1.0);
    let angle = fmin(fmax(s.angle, -90.0), 90.0);
    let speed = w.min_speed + (w.max_speed - w.min_speed) * power;
    let rad = (angle * pi()) / 180.0;
    let forward = fmax(0.0, rad.cos());
    let mut x = me.ox;
    let mut y = me.oy;
    let mut vx = me.dir * speed * forward;
    let mut vy = neg(speed) * rad.sin();
    // freeFallAccel: wind scaled by mass, gravity × weapon × sky.
    let wf = wind_factor(w.mass);
    let sky_mult = if s.sky == 1 { -0.90 } else if s.sky == 2 { 1.55 } else { 1.0 };
    let wind = fmin(fmax(s.wind, -90.0), 90.0);
    let wind_y = fmin(fmax(s.wind_y, -60.0), 60.0);
    let ax0 = wind * wf;
    let ay0 = 600.0 * w.gravity_scale * sky_mult + wind_y * wf;
    let mut deflected = false;
    let mut swirl: Option<Swirl> = None;
    let mut swirl_step = 0.0f64;
    let mut charged_mask: u8 = 0;
    let mut lightning_hits: u8 = 0;
    let mut air_steps: u32 = 0;
    let h = dt();
    for i in 1..721u32 {
        let fi = i as f64;
        let mut swirling = false;
        let mut release = false;
        match &swirl {
            Some(sw) => {
                swirling = true;
                swirl_step = swirl_step + 1.0;
                let (nx, ny) = swirl_point(sw, swirl_step);
                vx = (nx - x) / h;
                vy = (ny - y) / h;
                x = nx;
                y = ny;
                if swirl_step >= sw.steps { vx = sw.eject_vx; vy = sw.eject_vy; release = true; }
            }
            None => {}
        }
        if release { swirl = None; }
        if !swirling {
            if air_steps < 720 { air_steps = air_steps + 1; }
            let mut ax = ax0;
            let mut ay = ay0;
            if s.sky == 3 { ax = ax - vx * w.storm_drag; ay = ay - vy * w.storm_drag; }
            x = x + (vx * h + 0.5 * ax * h * h);
            y = y + (vy * h + 0.5 * ay * h * h);
            vx = vx + ax * h;
            vy = vy + ay * h;
            let mut bi: usize = 0;
            while bi < s.bubbles.len() && bi < 6 decreases 6 - bi {
                let bit: u8 = 1u8 << (bi as u8);
                if (charged_mask & bit) == 0 {
                    let dx = x - s.bubbles[bi].x;
                    let dy = y - s.bubbles[bi].y;
                    let r = s.bubbles[bi].r;
                    if dx * dx + dy * dy <= r * r {
                        charged_mask = charged_mask | bit;
                        if lightning_hits < 6 { lightning_hits = lightning_hits + 1; }
                        vx = vx * 1.10;
                        vy = vy * 1.10;
                    }
                }
                bi = bi + 1;
            }
            match &s.vortex {
                Some(v) => {
                    if !deflected && in_vortex(v, x, y) {
                        deflected = true;
                        swirl = Some(plan_swirl(v, x, y, vx, vy, s.team));
                        swirl_step = 0.0;
                    }
                }
                None => {}
            }
        }
        let held = match &swirl { Some(_) => true, None => false };
        if !held {
            match collide(map, &ca, &cb, s, x, y, deflected, fi) {
                Some((t, part, miss, bt)) => {
                    return ShotOut { hit_team: t, part, miss, barricade_team: bt, impact_x: js_round(x * 100.0) / 100.0,
                        impact_y: js_round(y * 100.0) / 100.0, duration_ms: js_round(fi * h * 1000.0), captured: deflected, lightning_hits, air_sec: (air_steps as f64) * h };
                }
                None => {}
            }
        }
    }
    ShotOut { hit_team: 2, part: 0, miss: 5, barricade_team: 2, impact_x: js_round(x * 100.0) / 100.0,
        impact_y: js_round(y * 100.0) / 100.0, duration_ms: js_round(720.0 * h * 1000.0), captured: deflected, lightning_hits, air_sec: (air_steps as f64) * h }
}

// ── Global effects (world-map.ts advanceWeather) and Arcane Mist ────────────────────────────────────────────────
// effect codes: 0 none, 1 Tornado, 2 River Dragon, 3 Blood Moon, 4 Dark Moon, 5 Heavy Storm, 6 Lightning Storm. One at a time, always.

pub struct Weather { pub effect: u8, pub turns: i64, pub seed: u32, pub tornado_cd: i64, pub sky_cd: i64, pub last_sky: u8, pub last_global: u8 }
pub struct Mist { pub a_left: i64, pub a_used: i64, pub b_left: i64, pub b_used: i64 }

pub fn weight(k: u8) -> f64 { if k == 1 || k == 6 { 3.0 } else { 2.0 } }

/// Weighted seeded pick of the next effect, never the one that just ended, nor a tornado on cooldown.
pub fn pick_global(rng: &mut Rng, tornado_cd: i64, last_global: u8) -> u8 {
    let mut pool: Vec<u8> = Vec::new();
    for k in 1..7u8 { if k != last_global && !(k == 1 && tornado_cd > 0) { pool.push(k); } }
    if pool.len() == 0 { for k in 1..7u8 { if k != last_global { pool.push(k); } } }
    let mut total = 0.0f64;
    let mut i: usize = 0;
    while i < pool.len() decreases pool.len() - i { total = total + weight(pool[i]); i = i + 1; }
    let mut r = rng.next() * total;
    let mut j: usize = 0;
    while j < pool.len() decreases pool.len() - j {
        r = r - weight(pool[j]);
        if r < 0.0 { return pool[j]; }
        j = j + 1;
    }
    if pool.len() > 0 { pool[pool.len() - 1] } else { 2 }
}

/// A fresh effect of this kind: 2 or 3 full rounds (4 or 6 turns); a tornado/dragon/lightning storm remembers its RNG state as seed.
pub fn make_effect(kind: u8, rng: &mut Rng, w: &mut Weather) {
    let turns = rng.int(2.0, 3.0) * 2.0;
    w.effect = kind;
    w.turns = if turns >= 6.0 { 6 } else { 4 };
    w.seed = 0;
    if kind == 1 { w.seed = rng.state; let _v = make_vortex(rng); }
    else if kind == 2 { w.seed = rng.state; let _d = make_dragon(rng); }
    else if kind == 6 { w.seed = rng.state; let _b = make_lightning_bubbles(rng); }
}

/// cooldownAfterEnd: a tornado waits 2 rounds; the ended effect is remembered so it never comes straight back.
pub fn end_effect(w: &mut Weather, kind: u8) {
    if kind == 1 { w.tornado_cd = 4; }
    w.sky_cd = 0;
    if kind >= 3 { w.last_sky = kind; }
    w.last_global = kind;
    w.effect = 0;
    w.turns = 0;
    w.seed = 0;
}

/// advanceWeather after one completed turn: count down, end, and at a round boundary (every 2 turns) start a new one.
pub fn advance_weather(w: &mut Weather, completed_turn: i64, rng: &mut Rng) {
    w.tornado_cd = if w.tornado_cd > 1 { w.tornado_cd - 1 } else { 0 };
    w.sky_cd = if w.sky_cd > 1 { w.sky_cd - 1 } else { 0 };
    if w.effect != 0 {
        let left = if w.turns > 7 { 6 } else if w.turns >= 1 { w.turns - 1 } else { 0 };
        if left >= 1 { w.turns = left; } else { let k = w.effect; end_effect(w, k); }
    }
    let boundary = completed_turn % 2 == 0;
    if boundary && w.effect == 0 && w.sky_cd == 0 {
        let k = pick_global(rng, w.tornado_cd, w.last_global);
        make_effect(k, rng, w);
    }
}

/// advanceArcaneMist (after the turn's damage): active mist counts down; under 10% HP it is granted once (pity); at a
/// round boundary a trailing team (< 50% HP, >= 10% behind, < 2 uses) gets it with a 50% roll.
pub fn mist_for(left: i64, used: i64, hp: i64, enemy_hp: i64, max_hp: i64, boundary: bool, rng: &mut Rng) -> (i64, i64) {
    let active = if left > 1 { left - 1 } else { 0 };
    let hpf = hp as f64;
    let maxf = max_hp as f64;
    let ef = enemy_hp as f64;
    if hp > 0 && hpf < maxf * 0.1 && used == 0 { return (4, 1); }
    if boundary && hp > 0 && hpf < maxf * 0.5 && ef - hpf >= maxf * 0.1 && used < 2 && active == 0 && rng.next() < 0.5 {
        return (4, if used >= 1 { 2 } else { 1 });
    }
    (active, used)
}

// ── Players and the turn rotation (reducer.ts nextTurn) ─────────────────────────────────────────────────────────

pub struct Player { pub id: String, pub team: u8, pub online: bool, pub joined: i64 }

/// Every player in join order (the old server kept players in an array in join order).
pub fn players_of(input: &Input) -> Vec<Player> {
    let mut all: Vec<Player> = Vec::new();
    let mut i: usize = 0;
    while i < input.p_team.len() decreases input.p_team.len() - i {
        let id = input.p_team[i].0.clone();
        let team: u8 = match input.p_team[i].1 { Input_p_team_value::TeamA => 0, Input_p_team_value::TeamB => 1 };
        let mut online = false;
        let mut joined: i64 = 0;
        let mut j: usize = 0;
        while j < input.p_online.len() decreases input.p_online.len() - j {
            if input.p_online[j].0.as_str() == id.as_str() { online = input.p_online[j].1; }
            j = j + 1;
        }
        let mut k: usize = 0;
        while k < input.p_joined.len() decreases input.p_joined.len() - k {
            if input.p_joined[k].0.as_str() == id.as_str() { joined = input.p_joined[k].1; }
            k = k + 1;
        }
        // insertion sort by join order (at most 8 players)
        let mut at: usize = all.len();
        let mut m: usize = 0;
        while m < all.len() decreases all.len() - m {
            if at == all.len() && joined < all[m].joined { at = m; }
            m = m + 1;
        }
        let at_ok = if at <= all.len() { at } else { all.len() };
        all.insert(at_ok, Player { id, team, online, joined });
        i = i + 1;
    }
    all
}

pub fn roster(all: &Vec<Player>, team: u8) -> Vec<usize> {
    let mut r: Vec<usize> = Vec::new();
    let mut i: usize = 0;
    while i < all.len() decreases all.len() - i { if all[i].team == team { r.push(i); } i = i + 1; }
    r
}

/// shooter codes: 0 nobody, 1 a human (id), 2 the AI
pub struct Turn { pub team: u8, pub kind: u8, pub id: String, pub cursor_a: i64, pub cursor_b: i64, pub skip_a: i64, pub skip_b: i64 }

/// pickIn: rotate fairly inside a team from its cursor, optionally only online players. Updates the cursor on success.
pub fn pick_in(all: &Vec<Player>, team: u8, require_online: bool, cursor: &mut i64) -> Option<usize> {
    let r = roster(all, team);
    let n = r.len();
    if n == 0 || n > 64 { return None; }
    let ni = n as i64;
    let c = if *cursor < -1000 || *cursor > 1000 { -1 } else { *cursor };
    // Normalize the cursor into 0..n-1 (same remainder as JS's ((c + k) % n + n) % n gives).
    let mut cc: i64 = c;
    while cc < 0 invariant ni >= 1, ni <= 64, cc <= 1000, cc >= -1000 - 64, decreases 64 - cc { cc = cc + ni; }
    while cc >= ni invariant ni >= 1, ni <= 64, cc >= 0, cc <= 1000, decreases cc { cc = cc - ni; }
    let mut k: i64 = 1;
    while k <= ni invariant ni >= 1, ni <= 64, cc >= 0, cc < ni, k >= 1, decreases ni + 1 - k {
        let sum = cc + k;
        let idx = if sum >= ni { sum - ni } else { sum };
        if idx >= 0 && idx < ni {
            let u = idx as usize;
            if u < r.len() {
                let p = r[u];
                if p < all.len() && (!require_online || all[p].online) { *cursor = idx; return Some(p); }
            }
        }
        k = k + 1;
    }
    None
}

/// nextTurn: alternate teams, rotate within a team, skip offline players; a Summon Dragon skip makes the opponent
/// shoot twice. With the AI: strict alternation. has_prev = false at match start (a coin flip picks the first team).
pub fn next_turn(all: &Vec<Player>, ai: u8, has_prev: bool, prev_team: u8, t: &Turn, rng: &mut Rng) -> Option<Turn> {
    let mut skip_a = t.skip_a;
    let mut skip_b = t.skip_b;
    let mut first: u8 = if has_prev { other(prev_team) } else { if rng.next() < 0.5 { 0 } else { 1 } };
    if has_prev {
        let cand_skip = if first == 0 { skip_a } else { skip_b };
        let prev_skip = if prev_team == 0 { skip_a } else { skip_b };
        if cand_skip > 0 && prev_skip > 0 {
            if skip_a > 0 { skip_a = skip_a - 1; }
            if skip_b > 0 { skip_b = skip_b - 1; }
        } else if cand_skip > 0 {
            if first == 0 { skip_a = skip_a - 1; } else { skip_b = skip_b - 1; }
            first = prev_team;
        }
    }
    let second = other(first);
    let mut ca = t.cursor_a;
    let mut cb = t.cursor_b;
    if ai <= 1 {
        if first == ai {
            return Some(Turn { team: first, kind: 2, id: String::new(), cursor_a: ca, cursor_b: cb, skip_a, skip_b });
        }
        let mut found: Option<usize> = None;
        if first == 0 { found = pick_in(all, 0, true, &mut ca); if found.is_none() { found = pick_in(all, 0, false, &mut ca); } }
        else { found = pick_in(all, 1, true, &mut cb); if found.is_none() { found = pick_in(all, 1, false, &mut cb); } }
        return match found {
            Some(p) => if p < all.len() { Some(Turn { team: first, kind: 1, id: all[p].id.clone(), cursor_a: ca, cursor_b: cb, skip_a, skip_b }) } else { None },
            None => None,
        };
    }
    let mut found: Option<usize> = None;
    let mut tries: u8 = 0;
    while tries < 4 && found.is_none() decreases 4 - tries {
        let team = if tries % 2 == 0 { first } else { second };
        let online = tries < 2;
        found = if team == 0 { pick_in(all, 0, online, &mut ca) } else { pick_in(all, 1, online, &mut cb) };
        tries = tries + 1;
    }
    match found {
        Some(p) => if p < all.len() { Some(Turn { team: all[p].team, kind: 1, id: all[p].id.clone(), cursor_a: ca, cursor_b: cb, skip_a, skip_b }) } else { None },
        None => None,
    }
}

// ── The AI opponent (ai.ts chooseAiShot): seeded weapon pick, power bisection with the real physics, human scatter ──

pub fn gaussian(rng: &mut Rng, sd: f64) -> f64 {
    let a = rng.next();
    let b = rng.next();
    let c = rng.next();
    let d = rng.next();
    let sum = a + b + c + d;
    (sum - 2.0) * (3.0f64).sqrt() * sd
}

pub struct Cand { pub angle: f64, pub power: f64, pub hit: bool, pub err: f64 }

pub fn better(c: &Cand, b: &Option<Cand>) -> bool {
    match b {
        None => true,
        Some(b) => (c.hit && !b.hit) || (c.hit == b.hit && fabs(c.err) < fabs(b.err)),
    }
}

pub fn copy_cand(c: &Cand) -> Cand { Cand { angle: c.angle, power: c.power, hit: c.hit, err: c.err } }

pub fn sample(map: &MapCfg, base: &ShotIn, angle: f64, power: f64, target_x: f64, dir: f64, budget: &mut i64, best: &mut Option<Cand>) -> Cand {
    if *budget > 0 { *budget = *budget - 1; }
    let s = ShotIn { team: base.team, weapon: base.weapon, angle, power, wind: base.wind, wind_y: base.wind_y,
        vortex: copy_vortex(&base.vortex), dragon: copy_dragon(&base.dragon), sky: base.sky, bubbles: copy_bubbles(&base.bubbles), clock_ms: base.clock_ms, bar_a: base.bar_a, bar_b: base.bar_b };
    let r = simulate_shot(map, &s);
    let c = Cand { angle, power, hit: r.hit_team == other(base.team), err: (r.impact_x - target_x) * dir };
    if better(&c, best) { *best = Some(copy_cand(&c)); }
    c
}

pub fn copy_vortex(v: &Option<Vortex>) -> Option<Vortex> {
    match v { Some(v) => Some(Vortex { x: v.x, top_y: v.top_y, bottom_y: v.bottom_y, radius: v.radius, spin: v.spin, seed: v.seed }), None => None }
}
pub fn copy_dragon(d: &Option<Dragon>) -> Option<Dragon> {
    match d {
        Some(d) => Some(Dragon { x: d.x, y: d.y, radius: d.radius, amp_x: d.amp_x, amp_y: d.amp_y, freq_x: d.freq_x, freq_y: d.freq_y, phase_x: d.phase_x, phase_y: d.phase_y }),
        None => None,
    }
}
pub fn copy_bubbles(bs: &Vec<Bubble>) -> (res: Vec<Bubble>)
    ensures res@.len() == bs@.len(),
{
    let mut out: Vec<Bubble> = Vec::new();
    let mut i: usize = 0;
    while i < bs.len() invariant out@.len() == i, i <= bs@.len(), decreases bs.len() - i {
        out.push(Bubble { x: bs[i].x, y: bs[i].y, r: bs[i].r });
        i = i + 1;
    }
    out
}

/// solve: per launch angle, bisect power on the horizontal error toward the enemy core (7 halvings), within budget.
pub fn solve(map: &MapCfg, base: &ShotIn, angles: &Vec<f64>, budget: &mut i64) -> Option<Cand> {
    let enemy = if base.team == 0 { castle_for(1, &map.b) } else { castle_for(0, &map.a) };
    let me = if base.team == 0 { castle_for(0, &map.a) } else { castle_for(1, &map.b) };
    let target_x = enemy.core.x + enemy.core.w / 2.0;
    let dir = me.dir;
    let mut best: Option<Cand> = None;
    let mut ai: usize = 0;
    while ai < angles.len() decreases angles.len() - ai {
        if *budget <= 0 { break; }
        let angle = angles[ai];
        let far = sample(map, base, angle, 1.0, target_x, dir, budget, &mut best);
        if !(far.err < 0.0 && !far.hit) {
            let mut lo = 0.0f64;
            let mut hi = 1.0f64;
            let mut i: u8 = 0;
            while i < 7 && *budget > 0 decreases 7 - i {
                let mid = (lo + hi) / 2.0;
                let c = sample(map, base, angle, mid, target_x, dir, budget, &mut best);
                if c.err < 0.0 { lo = mid; } else { hi = mid; }
                i = i + 1;
            }
            let done = match &best { Some(b) => b.hit, None => false };
            if done { return best; }
        }
        ai = ai + 1;
    }
    best
}

pub fn angles_for(w: u8, rng: &mut Rng) -> Vec<f64> {
    // Seeded jitter on the first choice so the AI doesn't always lob the same arc.
    let jitter = js_round((rng.next() - 0.5) * 8.0);
    let mut xs: Vec<f64> = Vec::new();
    if w == 0 { xs.push(35.0 + jitter); xs.push(45.0); xs.push(25.0); xs.push(55.0); }
    else if w == 1 { xs.push(50.0 + jitter); xs.push(60.0); xs.push(40.0); xs.push(68.0); }
    else if w == 2 { xs.push(45.0 + jitter); xs.push(55.0); xs.push(35.0); xs.push(62.0); }
    else { xs.push(40.0 + jitter); xs.push(50.0); xs.push(30.0); xs.push(58.0); }
    xs
}

/// The AI's shot: (weapon, angle_milli, power_milli). base carries the turn's wind, hazards, sky, barricades and clock.
pub fn choose_ai_shot(map: &MapCfg, base: &ShotIn, enemy_hp: i64, my_skip: i64, dragon_up: bool, enemy_mist: bool, rng: &mut Rng) -> (u8, i64, i64) {
    let dragon_ok = !dragon_up && my_skip == 0;
    let roll = rng.next();
    let mut first: u8 = 0;
    let mut chosen = false;
    if dragon_ok && enemy_hp <= 80 && roll < 0.6 { first = 3; chosen = true; }
    if !chosen && dragon_ok && roll < 0.08 { first = 3; chosen = true; }
    if !chosen {
        let strong = fabs(base.wind) >= 40.0;
        let r = rng.next();
        first = if strong { if r < 0.55 { 2 } else if r < 0.85 { 1 } else { 0 } } else { if r < 0.45 { 1 } else if r < 0.75 { 2 } else { 0 } };
    }
    let mut order: Vec<u8> = Vec::new();
    order.push(first);
    if first != 1 { order.push(1); }
    if first != 2 { order.push(2); }
    if first != 0 { order.push(0); }
    let mut budget: i64 = 48;
    let mut pick: Option<(u8, Cand)> = None;
    let mut oi: usize = 0;
    while oi < order.len() decreases order.len() - oi {
        if budget <= 0 { break; }
        let weapon = order[oi];
        if !(weapon == 3 && dragon_up) {
            let angles = angles_for(weapon, rng);
            let wb = ShotIn { team: base.team, weapon, angle: 0.0, power: 0.0, wind: base.wind, wind_y: base.wind_y,
                vortex: copy_vortex(&base.vortex), dragon: copy_dragon(&base.dragon), sky: base.sky, bubbles: copy_bubbles(&base.bubbles), clock_ms: base.clock_ms, bar_a: base.bar_a, bar_b: base.bar_b };
            match solve(map, &wb, &angles, &mut budget) {
                Some(c) => {
                    let take = match &pick { None => true, Some((_, p)) => (c.hit && !p.hit) || (c.hit == p.hit && fabs(c.err) < fabs(p.err)) };
                    if take { pick = Some((weapon, c)); }
                }
                None => {}
            }
            let done = match &pick { Some((_, p)) => p.hit, None => false };
            if done { break; }
        }
        oi = oi + 1;
    }
    let (weapon, aim_angle, aim_power) = match &pick { Some((w, c)) => (*w, c.angle, c.power), None => (1u8, 50.0, 0.7) };
    let (sd_a, sd_p) = if enemy_mist { (8.0, 0.13) } else { (4.0, 0.065) };
    let ga = gaussian(rng, sd_a);
    let angle = js_round(fmin(fmax(aim_angle + ga, -90.0), 90.0) * 10.0);       // tenths of a degree
    let gp = gaussian(rng, sd_p);
    let power = js_round(fmin(fmax(aim_power + gp, 0.0), 1.0) * 1000.0);        // thousandths
    let tenths = angle as i64;
    let tenths_ok: i64 = if tenths < -900 { -900 } else if tenths > 900 { 900 } else { tenths };
    (weapon, tenths_ok * 100, power as i64)
}

// ── The match id (Rng.uuid): 32 seeded hex digits shaped like an RFC 4122 v4 UUID ───────────────────────────────

pub fn hex_digit(d: f64) -> &'static str {
    let n = d as i64;
    if n == 0 { "0" } else if n == 1 { "1" } else if n == 2 { "2" } else if n == 3 { "3" } else if n == 4 { "4" }
    else if n == 5 { "5" } else if n == 6 { "6" } else if n == 7 { "7" } else if n == 8 { "8" } else if n == 9 { "9" }
    else if n == 10 { "a" } else if n == 11 { "b" } else if n == 12 { "c" } else if n == 13 { "d" } else if n == 14 { "e" } else { "f" }
}

pub fn uuid(rng: &mut Rng) -> String {
    let mut digits: Vec<f64> = Vec::new();
    for _i in 0..32u8 { let d = rng.int(0.0, 15.0); digits.push(d); }
    let variant = 8.0 + rng.int(0.0, 3.0);   // drawn after the 32 digits, as Rng.uuid does
    let mut s = String::new();
    let mut i: usize = 0;
    while i < digits.len() decreases digits.len() - i {
        if i == 8 || i == 12 || i == 16 || i == 20 { s.push_str("-"); }
        let d = if i == 12 { 4.0 } else if i == 16 { variant } else { digits[i] };
        s.push_str(hex_digit(d));
        i = i + 1;
    }
    s
}

// ── Converting between the generated Input/Answer enums and our small integer codes ─────────────────────────────

pub fn effect_in(e: &Input_effect) -> u8 {
    match e { Input_effect::NoEffect => 0, Input_effect::Tornado => 1, Input_effect::RiverDragon => 2, Input_effect::BloodMoon => 3, Input_effect::DarkMoon => 4, Input_effect::HeavyStorm => 5, Input_effect::LightningStorm => 6 }
}
pub fn last_global_in(e: &Input_last_global) -> u8 {
    match e { Input_last_global::NoEffect => 0, Input_last_global::Tornado => 1, Input_last_global::RiverDragon => 2, Input_last_global::BloodMoon => 3, Input_last_global::DarkMoon => 4, Input_last_global::HeavyStorm => 5, Input_last_global::LightningStorm => 6 }
}
pub fn last_sky_in(e: &Input_last_sky) -> u8 {
    match e { Input_last_sky::NoEffect => 0, Input_last_sky::Tornado => 1, Input_last_sky::RiverDragon => 2, Input_last_sky::BloodMoon => 3, Input_last_sky::DarkMoon => 4, Input_last_sky::HeavyStorm => 5, Input_last_sky::LightningStorm => 6 }
}
pub fn effect_out(k: u8) -> Answer_effect {
    if k == 1 { Answer_effect::Tornado } else if k == 2 { Answer_effect::RiverDragon } else if k == 3 { Answer_effect::BloodMoon } else if k == 4 { Answer_effect::DarkMoon } else if k == 5 { Answer_effect::HeavyStorm } else if k == 6 { Answer_effect::LightningStorm } else { Answer_effect::NoEffect }
}
pub fn last_global_out(k: u8) -> Answer_last_global {
    if k == 1 { Answer_last_global::Tornado } else if k == 2 { Answer_last_global::RiverDragon } else if k == 3 { Answer_last_global::BloodMoon } else if k == 4 { Answer_last_global::DarkMoon } else if k == 5 { Answer_last_global::HeavyStorm } else if k == 6 { Answer_last_global::LightningStorm } else { Answer_last_global::NoEffect }
}
pub fn last_sky_out(k: u8) -> Answer_last_sky {
    if k == 3 { Answer_last_sky::BloodMoon } else if k == 4 { Answer_last_sky::DarkMoon } else if k == 5 { Answer_last_sky::HeavyStorm } else if k == 6 { Answer_last_sky::LightningStorm } else { Answer_last_sky::NoEffect }
}
pub fn weapon_in(w: &Input_weapon) -> u8 {
    match w { Input_weapon::BallistaArrow => 0, Input_weapon::CatapultBoulder => 1, Input_weapon::ArcaneFireball => 2, Input_weapon::DragonStrike => 3 }
}
pub fn weapon_out(w: u8) -> Answer_shot_weapon {
    if w == 0 { Answer_shot_weapon::BallistaArrow } else if w == 1 { Answer_shot_weapon::CatapultBoulder } else if w == 2 { Answer_shot_weapon::ArcaneFireball } else { Answer_shot_weapon::DragonStrike }
}
pub fn team_out(t: u8) -> Answer_next_team { if t == 0 { Answer_next_team::TeamA } else { Answer_next_team::TeamB } }
pub fn winner_out(t: u8) -> Answer_winner {
    if t == 0 { Answer_winner::Some(Answer_winner_Some::TeamA) } else if t == 1 { Answer_winner::Some(Answer_winner_Some::TeamB) } else { Answer_winner::None }
}
pub fn hit_team_out(t: u8) -> Answer_shot_hit_team {
    if t == 0 { Answer_shot_hit_team::Some(Answer_shot_hit_team_Some::TeamA) } else if t == 1 { Answer_shot_hit_team::Some(Answer_shot_hit_team_Some::TeamB) } else { Answer_shot_hit_team::None }
}
pub fn bar_team_out(t: u8) -> Answer_shot_barricade_team {
    if t == 0 { Answer_shot_barricade_team::Some(Answer_shot_barricade_team_Some::TeamA) } else if t == 1 { Answer_shot_barricade_team::Some(Answer_shot_barricade_team_Some::TeamB) } else { Answer_shot_barricade_team::None }
}
pub fn stand_team_out(t: u8) -> Answer_shot_last_stand_team {
    if t == 0 { Answer_shot_last_stand_team::Some(Answer_shot_last_stand_team_Some::TeamA) } else if t == 1 { Answer_shot_last_stand_team::Some(Answer_shot_last_stand_team_Some::TeamB) } else { Answer_shot_last_stand_team::None }
}
pub fn part_out(p: u8) -> Answer_shot_hit_part {
    if p == 1 { Answer_shot_hit_part::Tower } else if p == 2 { Answer_shot_hit_part::Roof } else if p == 3 { Answer_shot_hit_part::Core } else { Answer_shot_hit_part::NoPart }
}
pub fn miss_out(m: u8) -> Answer_shot_miss {
    if m == 1 { Answer_shot_miss::MissGround } else if m == 2 { Answer_shot_miss::MissRiver } else if m == 3 { Answer_shot_miss::MissSpikes }
    else if m == 4 { Answer_shot_miss::MissOffmap } else if m == 5 { Answer_shot_miss::MissTimeout } else if m == 6 { Answer_shot_miss::MissDragonBlock }
    else if m == 7 { Answer_shot_miss::MissBarricade } else { Answer_shot_miss::NoMiss }
}
pub fn proc_out(p: u8) -> Answer_shot_proc { if p == 1 { Answer_shot_proc::CritProc } else if p == 2 { Answer_shot_proc::BurnProc } else { Answer_shot_proc::NoProc } }
pub fn shooter_out(t: &Turn) -> Answer_next_shooter {
    if t.kind == 1 { Answer_next_shooter::Human(t.id.clone()) } else if t.kind == 2 { Answer_next_shooter::Bot } else { Answer_next_shooter::NoShooter }
}

// ── The contract Verus proves for every answer (mirrors the Quint guards' bounds) ───────────────────────────────

pub open spec fn mist_in_range(left: i64, used: i64) -> bool {
    0 <= left <= 4 && 0 <= used <= 2 && (left == 0 || used >= 1)
}

pub open spec fn answer_in_contract(a: &Answer) -> bool {
    &&& a.hp_a >= 0 && a.hp_b >= 0
    &&& 0 <= a.exits <= 3 && 0 <= a.arrivals <= 3
    &&& a.lead <= 20000
    &&& 0 <= a.effect_turns <= 6
    &&& mist_in_range(a.mist_a_left, a.mist_a_used) && mist_in_range(a.mist_b_left, a.mist_b_used)
    &&& a.skip_a >= 0 && a.skip_b >= 0 && a.cursor_a >= -1 && a.cursor_b >= -1
    &&& a.tornado_cd >= 0 && a.sky_cd >= 0
    &&& 0 <= a.stat_hits <= 1 && 0 <= a.stat_crits <= 1 && 0 <= a.stat_damage <= 10000
    &&& 0 <= a.shot_damage <= 10000 && 0 <= a.shot_duration <= 20000
}

/// The last gate: an answer outside the contract is never sent (we fail closed: None = engine_failed). Verus proves the
/// "ensures" for every path, so call() inherits it.
pub fn checked(a: Answer) -> (r: Option<Answer>)
    ensures r matches Some(x) ==> answer_in_contract(&x),
{
    let ok = a.hp_a >= 0 && a.hp_b >= 0 && a.exits >= 0 && a.exits <= 3 && a.arrivals >= 0 && a.arrivals <= 3
        && a.lead <= 20000 && a.effect_turns >= 0 && a.effect_turns <= 6
        && a.mist_a_left >= 0 && a.mist_a_left <= 4 && a.mist_a_used >= 0 && a.mist_a_used <= 2 && (a.mist_a_left == 0 || a.mist_a_used >= 1)
        && a.mist_b_left >= 0 && a.mist_b_left <= 4 && a.mist_b_used >= 0 && a.mist_b_used <= 2 && (a.mist_b_left == 0 || a.mist_b_used >= 1)
        && a.skip_a >= 0 && a.skip_b >= 0 && a.cursor_a >= -1 && a.cursor_b >= -1 && a.tornado_cd >= 0 && a.sky_cd >= 0
        && a.stat_hits >= 0 && a.stat_hits <= 1 && a.stat_crits >= 0 && a.stat_crits <= 1 && a.stat_damage >= 0 && a.stat_damage <= 10000
        && a.shot_damage >= 0 && a.shot_damage <= 10000 && a.shot_duration >= 0 && a.shot_duration <= 20000;
    if ok { Some(a) } else { None }
}

/// Inputs outside these ranges are not a real room: answer None rather than reason about absurd numbers.
/// The spec version of sane, for proofs: once call() has checked sane(input), Verus knows every bound below.
pub open spec fn sane_spec(input: &Input) -> bool {
        input.now >= 0 && input.now <= 1000000000000000 && input.started_at >= 0 && input.started_at <= 1000000000000000
        && input.hp_a >= 0 && input.hp_a <= 100000 && input.hp_b >= 0 && input.hp_b <= 100000
        && input.max_hp >= 1 && input.max_hp <= 100000 && input.castle_max_hp >= 1 && input.castle_max_hp <= 100000
        && input.turn_no >= 0 && input.turn_no <= 1000000000 && input.skip_a >= 0 && input.skip_a <= 1000 && input.skip_b >= 0 && input.skip_b <= 1000
        && input.effect_turns >= 0 && input.effect_turns <= 100 && input.tornado_cd >= 0 && input.tornado_cd <= 100 && input.sky_cd >= 0 && input.sky_cd <= 100
        && input.mist_a_left >= 0 && input.mist_a_left <= 4 && input.mist_a_used >= 0 && input.mist_a_used <= 2
        && input.mist_b_left >= 0 && input.mist_b_left <= 4 && input.mist_b_used >= 0 && input.mist_b_used <= 2
        && input.p_team@.len() >= 1 && input.p_team@.len() <= 8 && input.p_online@.len() <= 8 && input.p_joined@.len() <= 8
        && input.rng_state >= 0 && input.rng_state <= 4294967295 && input.map_seed >= 0 && input.map_seed <= 4294967295
        && input.effect_seed >= 0 && input.effect_seed <= 4294967295
        && input.wind_x >= -1000000 && input.wind_x <= 1000000 && input.wind_y >= -1000000 && input.wind_y <= 1000000
        && input.angle_milli >= -1000000 && input.angle_milli <= 1000000 && input.power_milli >= -1000000 && input.power_milli <= 1000000
}

pub fn sane(input: &Input) -> (r: bool)
    ensures r == sane_spec(input),
{
        input.now >= 0 && input.now <= 1000000000000000 && input.started_at >= 0 && input.started_at <= 1000000000000000
        && input.hp_a >= 0 && input.hp_a <= 100000 && input.hp_b >= 0 && input.hp_b <= 100000
        && input.max_hp >= 1 && input.max_hp <= 100000 && input.castle_max_hp >= 1 && input.castle_max_hp <= 100000
        && input.turn_no >= 0 && input.turn_no <= 1000000000 && input.skip_a >= 0 && input.skip_a <= 1000 && input.skip_b >= 0 && input.skip_b <= 1000
        && input.effect_turns >= 0 && input.effect_turns <= 100 && input.tornado_cd >= 0 && input.tornado_cd <= 100 && input.sky_cd >= 0 && input.sky_cd <= 100
        && input.mist_a_left >= 0 && input.mist_a_left <= 4 && input.mist_a_used >= 0 && input.mist_a_used <= 2
        && input.mist_b_left >= 0 && input.mist_b_left <= 4 && input.mist_b_used >= 0 && input.mist_b_used <= 2
        && input.p_team.len() >= 1 && input.p_team.len() <= 8 && input.p_online.len() <= 8 && input.p_joined.len() <= 8
        && input.rng_state >= 0 && input.rng_state <= 4294967295 && input.map_seed >= 0 && input.map_seed <= 4294967295
        && input.effect_seed >= 0 && input.effect_seed <= 4294967295
        && input.wind_x >= -1000000 && input.wind_x <= 1000000 && input.wind_y >= -1000000 && input.wind_y <= 1000000
        && input.angle_milli >= -1000000 && input.angle_milli <= 1000000 && input.power_milli >= -1000000 && input.power_milli <= 1000000
}

/// The transition announcements between two effect states (effectTransitions): (exits, arrivals).
pub fn transitions(prev_effect: u8, next_effect: u8, prev_mist: &Mist, next_mist: &Mist) -> (i64, i64) {
    let mut exits: i64 = 0;
    let mut arrivals: i64 = 0;
    if prev_effect != 0 && prev_effect != next_effect { exits = exits + 1; }
    if prev_mist.a_left > 0 && next_mist.a_left == 0 { exits = exits + 1; }
    if prev_mist.b_left > 0 && next_mist.b_left == 0 { exits = exits + 1; }
    if next_effect != 0 && prev_effect != next_effect { arrivals = arrivals + 1; }
    if prev_mist.a_left == 0 && next_mist.a_left > 0 { arrivals = arrivals + 1; }
    if prev_mist.b_left == 0 && next_mist.b_left > 0 { arrivals = arrivals + 1; }
    (exits, arrivals)
}

pub fn hazards(w: &Weather) -> (Option<Vortex>, Option<Dragon>, u8, Vec<Bubble>) {
    if w.effect == 1 { let mut r = Rng { state: w.seed }; (Some(make_vortex(&mut r)), None, 0, Vec::new()) }
    else if w.effect == 2 { let mut r = Rng { state: w.seed }; (None, Some(make_dragon(&mut r)), 0, Vec::new()) }
    else if w.effect == 3 { (None, None, 1, Vec::new()) }
    else if w.effect == 4 { (None, None, 2, Vec::new()) }
    else if w.effect == 5 { (None, None, 3, Vec::new()) }
    else if w.effect == 6 { let mut r = Rng { state: w.seed }; (None, None, 4, make_lightning_bubbles(&mut r)) }
    else { (None, None, 0, Vec::new()) }
}

/// A fresh room seed when the room has none yet (open_room starts rng_state at 0; the old server used a crypto seed):
/// mix the start time and the player ids. Still a pure function of the input, so every replay agrees.
pub fn fresh_seed(input: &Input) -> u32 {
    let mut h: u32 = to_u32_bits((input.now % 4294967296) as f64) ^ 0x9e3779b9u32;
    h = (h ^ (h >> 16u32)).wrapping_mul(0x85ebca6bu32);
    let mut i: usize = 0;
    while i < input.p_team.len() decreases input.p_team.len() - i {
        h = (h ^ (i as u32)).wrapping_mul(0xc2b2ae35u32);
        i = i + 1;
    }
    let mut r = Rng { state: h };
    let a = r.next();
    to_u32_bits((a * 4294967296.0).floor()) ^ h
}

// ── THE ENTRY POINT ─────────────────────────────────────────────────────────────────────────────────────────────

pub fn call(input: Input) -> (answer: Option<Answer>)
    ensures answer matches Some(a) ==> answer_in_contract(&a),
{
    if !sane(&input) { return None; }
    let all = players_of(&input);
    let effects_on = input.effects_enabled;
    let mut w = Weather {
        effect: effect_in(&input.effect), turns: input.effect_turns, seed: input.effect_seed as u32,
        tornado_cd: input.tornado_cd, sky_cd: input.sky_cd, last_sky: last_sky_in(&input.last_sky), last_global: last_global_in(&input.last_global),
    };
    let mist0 = Mist { a_left: input.mist_a_left, a_used: input.mist_a_used, b_left: input.mist_b_left, b_used: input.mist_b_used };
    let turn_team: u8 = match input.turn_team { Input_turn_team::TeamA => 0, Input_turn_team::TeamB => 1 };
    let cur = Turn { team: turn_team, kind: 0, id: String::new(), cursor_a: input.cursor_a, cursor_b: input.cursor_b, skip_a: input.skip_a, skip_b: input.skip_b };

    // ── START: roll the match (reducer START_GAME): id, map, opening effect, first shooter, intro length ──
    let starting = match input.kind { Input_kind::AskStart => true, _ => false };
    if starting {
        let size_a = roster(&all, 0).len();
        let size_b = roster(&all, 1).len();
        let ai: u8 = if size_a == 0 { 0 } else if size_b == 0 { 1 } else { 2 };
        let seed = if input.rng_state == 0 { fresh_seed(&input) } else { input.rng_state as u32 };
        let mut rng = Rng { state: seed };
        let match_id = uuid(&mut rng);
        let map_seed = to_u32_bits(rng.int(0.0, 4294967295.0));
        let mut ow = Weather { effect: 0, turns: 0, seed: 0, tornado_cd: 0, sky_cd: 0, last_sky: 0, last_global: 0 };
        if effects_on {
            let _opening = rng.next();             // OPENING_EFFECT_CHANCE = 1: always an opening effect (draw kept)
            let k = pick_global(&mut rng, 0, 0);
            make_effect(k, &mut rng, &mut ow);
        }
        let start = Turn { team: 0, kind: 0, id: String::new(), cursor_a: -1, cursor_b: -1, skip_a: 0, skip_b: 0 };
        let t = match next_turn(&all, ai, false, 0, &start, &mut rng) { Some(t) => t, None => { return None; } };
        let (wx, wy) = if input.wind_enabled { wind_for_match(map_seed) } else { (0, 0) };
        let lead: u64 = (if input.wind_enabled { 6800 } else { 0 }) + (if ow.effect != 0 { 6800 } else { 0 });
        let hp = input.castle_max_hp;
        return checked(Answer {
            kind: Answer_kind::Started, rng_state: rng.state as i64, match_id, map_seed: map_seed as i64, wind_x: wx, wind_y: wy,
            hp_a: hp, hp_b: hp, barricade_a: true, barricade_b: true, mist_a_left: 0, mist_a_used: 0, mist_b_left: 0, mist_b_used: 0,
            effect: effect_out(ow.effect), effect_turns: ow.turns, effect_seed: ow.seed as i64, last_global: Answer_last_global::NoEffect,
            last_sky: Answer_last_sky::NoEffect, tornado_cd: 0, sky_cd: 0,
            next_team: team_out(t.team), next_shooter: shooter_out(&t), cursor_a: t.cursor_a, cursor_b: t.cursor_b, skip_a: t.skip_a, skip_b: t.skip_b,
            winner: Answer_winner::None, dragon_hit: false, exits: 0, arrivals: 0, lead, stat_hits: 0, stat_crits: 0, stat_damage: 0,
            shot_weapon: Answer_shot_weapon::BallistaArrow, shot_angle: 0, shot_power: 0, shot_hit_team: Answer_shot_hit_team::None,
            shot_hit_part: Answer_shot_hit_part::NoPart, shot_miss: Answer_shot_miss::NoMiss, shot_damage: 0, shot_critical: false,
            shot_proc: Answer_shot_proc::NoProc, shot_barricade_team: Answer_shot_barricade_team::None,
            shot_last_stand_team: Answer_shot_last_stand_team::None, shot_impact_x: 0, shot_impact_y: 0, shot_duration: 0, shot_dragon_clock: 0,
        });
    }

    let ai: u8 = match input.ai_team { Input_ai_team::Some(Input_ai_team_Some::TeamA) => 0, Input_ai_team::Some(Input_ai_team_Some::TeamB) => 1, Input_ai_team::None => 2 };
    let mut rng = Rng { state: input.rng_state as u32 };
    let max_hp = input.max_hp;

    // ── ADVANCE: a timed-out turn (reducer onAlarm): next shooter, then the effects tick, no damage ──
    let advancing = match input.kind { Input_kind::AskAdvance => true, _ => false };
    if advancing {
        let t = match next_turn(&all, ai, true, turn_team, &cur, &mut rng) { Some(t) => t, None => { return None; } };
        let mut mist = Mist { a_left: 0, a_used: 0, b_left: 0, b_used: 0 };
        let prev_effect = w.effect;
        if effects_on {
            advance_weather(&mut w, input.turn_no, &mut rng);
            let boundary = input.turn_no % 2 == 0;
            let (al, au) = mist_for(mist0.a_left, mist0.a_used, input.hp_a, input.hp_b, max_hp, boundary, &mut rng);
            let (bl, bu) = mist_for(mist0.b_left, mist0.b_used, input.hp_b, input.hp_a, max_hp, boundary, &mut rng);
            mist = Mist { a_left: al, a_used: au, b_left: bl, b_used: bu };
        } else {
            w = Weather { effect: 0, turns: 0, seed: 0, tornado_cd: 0, sky_cd: 0, last_sky: 0, last_global: 0 };
        }
        let (exits, arrivals) = transitions(prev_effect, w.effect, &mist0, &mist);
        return checked(Answer {
            kind: Answer_kind::Advanced, rng_state: rng.state as i64, match_id: String::new(), map_seed: input.map_seed, wind_x: input.wind_x, wind_y: input.wind_y,
            hp_a: input.hp_a, hp_b: input.hp_b, barricade_a: input.barricade_a, barricade_b: input.barricade_b,
            mist_a_left: mist.a_left, mist_a_used: mist.a_used, mist_b_left: mist.b_left, mist_b_used: mist.b_used,
            effect: effect_out(w.effect), effect_turns: w.turns, effect_seed: w.seed as i64, last_global: last_global_out(w.last_global),
            last_sky: last_sky_out(w.last_sky), tornado_cd: w.tornado_cd, sky_cd: w.sky_cd,
            next_team: team_out(t.team), next_shooter: shooter_out(&t), cursor_a: t.cursor_a, cursor_b: t.cursor_b, skip_a: t.skip_a, skip_b: t.skip_b,
            winner: Answer_winner::None, dragon_hit: false, exits, arrivals, lead: 0, stat_hits: 0, stat_crits: 0, stat_damage: 0,
            shot_weapon: Answer_shot_weapon::BallistaArrow, shot_angle: 0, shot_power: 0, shot_hit_team: Answer_shot_hit_team::None,
            shot_hit_part: Answer_shot_hit_part::NoPart, shot_miss: Answer_shot_miss::NoMiss, shot_damage: 0, shot_critical: false,
            shot_proc: Answer_shot_proc::NoProc, shot_barricade_team: Answer_shot_barricade_team::None,
            shot_last_stand_team: Answer_shot_last_stand_team::None, shot_impact_x: 0, shot_impact_y: 0, shot_duration: 0, shot_dragon_clock: 0,
        });
    }

    // ── SHOT (a human SHOOT or the AI's alarm): reducer resolveShot ──
    let map = map_from_seed(input.map_seed as u32);
    let clock: i64 = if input.now >= input.started_at { input.now - input.started_at } else { 0 };
    let (vortex, dragon, sky, bubbles) = hazards(&w);
    let base = ShotIn { team: turn_team, weapon: 0, angle: 0.0, power: 0.0, wind: (input.wind_x as f64) / 1000.0, wind_y: (input.wind_y as f64) / 1000.0,
        vortex, dragon, sky, bubbles, clock_ms: clock as f64, bar_a: input.barricade_a, bar_b: input.barricade_b };
    let is_ai = match input.kind { Input_kind::AskAiShot => true, _ => false };
    let (weapon, angle_milli, power_milli) = if is_ai {
        let enemy_hp = if turn_team == 0 { input.hp_b } else { input.hp_a };
        let my_skip = if turn_team == 0 { input.skip_a } else { input.skip_b };
        let enemy_mist = if turn_team == 0 { input.mist_b_left > 0 } else { input.mist_a_left > 0 };
        choose_ai_shot(&map, &base, enemy_hp, my_skip, w.effect == 2, enemy_mist, &mut rng)
    } else {
        (weapon_in(&input.weapon), input.angle_milli, input.power_milli)
    };
    let am = if angle_milli < -90000 { -90000 } else if angle_milli > 90000 { 90000 } else { angle_milli };
    let pm = if power_milli < 0 { 0 } else if power_milli > 1000 { 1000 } else { power_milli };
    let shot = ShotIn { team: turn_team, weapon, angle: (am as f64) / 1000.0, power: (pm as f64) / 1000.0, wind: base.wind, wind_y: base.wind_y,
        vortex: copy_vortex(&base.vortex), dragon: copy_dragon(&base.dragon), sky, bubbles: copy_bubbles(&base.bubbles), clock_ms: base.clock_ms, bar_a: base.bar_a, bar_b: base.bar_b };
    let r = simulate_shot(&map, &shot);
    let hit = r.miss == 0 && r.hit_team <= 1;
    let mut hp_a = input.hp_a;
    let mut hp_b = input.hp_b;
    let mut bar_a = input.barricade_a;
    let mut bar_b = input.barricade_b;
    if r.miss == 7 { if r.barricade_team == 0 { bar_a = false; } else if r.barricade_team == 1 { bar_b = false; } }
    let dragon_hit = r.miss == 6;
    let mut mist = Mist { a_left: mist0.a_left, a_used: mist0.a_used, b_left: mist0.b_left, b_used: mist0.b_used };
    let mut last_stand: u8 = 2;
    if dragon_hit {
        // RETALIATION: the hit dragon scorches the firing team's own castle (50) and leaves.
        let (nh, stood) = damage_castle(if turn_team == 0 { hp_a } else { hp_b }, 50, if turn_team == 0 { mist.a_used } else { mist.b_used }, effects_on);
        if turn_team == 0 { hp_a = nh; } else { hp_b = nh; }
        if stood { last_stand = turn_team; if turn_team == 0 { mist.a_left = 4; mist.a_used = 1; } else { mist.b_left = 4; mist.b_used = 1; } }
        end_effect(&mut w, 2);
    }
    let proc_: u8 = if hit { if rng.next() < 0.15 { if weapon == 2 { 2 } else { 1 } } else { 0 } } else { 0 };
    let normal_dmg: i64 = if hit { damage_for(weapon, r.part, proc_ != 0, r.captured, r.lightning_hits, r.air_sec) } else { 0 };
    let mut dealt: i64 = normal_dmg;
    if hit {
        let ht = r.hit_team;
        if r.part == 3 {
            // Center Core hit = TRUE INSTANT KO (auto-win): drops target HP straight to 0, skipping Last Stand.
            let target_hp = if ht == 0 { hp_a } else { hp_b };
            let raw_dealt = if target_hp > normal_dmg { target_hp } else { normal_dmg };
            dealt = if raw_dealt > 10000 { 10000 } else { raw_dealt };
            if ht == 0 { hp_a = 0; } else { hp_b = 0; }
        } else {
            let (nh, stood) = damage_castle(if ht == 0 { hp_a } else { hp_b }, dealt, if ht == 0 { mist.a_used } else { mist.b_used }, effects_on);
            if ht == 0 { hp_a = nh; } else { hp_b = nh; }
            if stood { last_stand = ht; if ht == 0 { mist.a_left = 4; mist.a_used = 1; } else { mist.b_left = 4; mist.b_used = 1; } }
        }
    }
    let mut skip_a = input.skip_a;
    let mut skip_b = input.skip_b;
    if weapon == 3 { if turn_team == 0 { skip_a = skip_a + 1; } else { skip_b = skip_b + 1; } }
    let own_hp = if turn_team == 0 { hp_a } else { hp_b };
    let enemy_hp = if turn_team == 0 { hp_b } else { hp_a };
    let winner: u8 = if own_hp <= 0 { other(turn_team) } else if enemy_hp <= 0 { turn_team } else { 2 };
    let dur = r.duration_ms as i64;
    let duration: i64 = if dur < 0 { 0 } else if dur > 12000 { 12000 } else { dur };
    let ix = (js_round(r.impact_x * 100.0) as i64);
    let iy = (js_round(r.impact_y * 100.0) as i64);
    let ixm: i64 = if ix > -100000000 && ix < 100000000 { ix * 10 } else { 0 };
    let iym: i64 = if iy > -100000000 && iy < 100000000 { iy * 10 } else { 0 };
    let won = winner <= 1;
    // A winning shot ends the match: the next-turn fields are ignored by shot_resolved, so we echo the room's own.
    let mut next = Turn { team: turn_team, kind: 0, id: String::new(), cursor_a: input.cursor_a, cursor_b: input.cursor_b, skip_a, skip_b };
    let mut exits: i64 = 0;
    let mut arrivals: i64 = 0;
    let mut out_w = Weather { effect: effect_in(&input.effect), turns: input.effect_turns, seed: input.effect_seed as u32, tornado_cd: input.tornado_cd,
        sky_cd: input.sky_cd, last_sky: last_sky_in(&input.last_sky), last_global: last_global_in(&input.last_global) };
    let mut out_mist = Mist { a_left: mist0.a_left, a_used: mist0.a_used, b_left: mist0.b_left, b_used: mist0.b_used };
    if !won {
        let tb = Turn { team: turn_team, kind: 0, id: String::new(), cursor_a: input.cursor_a, cursor_b: input.cursor_b, skip_a, skip_b };
        next = match next_turn(&all, ai, true, turn_team, &tb, &mut rng) { Some(t) => t, None => { return None; } };
        let prev_effect = w.effect;
        if effects_on {
            advance_weather(&mut w, input.turn_no, &mut rng);
            let boundary = input.turn_no % 2 == 0;
            let (al, au) = mist_for(mist.a_left, mist.a_used, hp_a, hp_b, max_hp, boundary, &mut rng);
            let (bl, bu) = mist_for(mist.b_left, mist.b_used, hp_b, hp_a, max_hp, boundary, &mut rng);
            out_mist = Mist { a_left: al, a_used: au, b_left: bl, b_used: bu };
            // A Last Stand triggered by this shot keeps its full 2 rounds.
            if last_stand == 0 { out_mist.a_left = 4; out_mist.a_used = 1; }
            if last_stand == 1 { out_mist.b_left = 4; out_mist.b_used = 1; }
        } else {
            w = Weather { effect: 0, turns: 0, seed: 0, tornado_cd: 0, sky_cd: 0, last_sky: 0, last_global: 0 };
            out_mist = Mist { a_left: 0, a_used: 0, b_left: 0, b_used: 0 };
        }
        let (e, a) = transitions(prev_effect, w.effect, &mist0, &out_mist);
        exits = e;
        arrivals = a;
        out_w = w;
    }
    let st = if last_stand == 0 { 0u8 } else if last_stand == 1 { 1u8 } else { 2u8 };
    checked(Answer {
        kind: Answer_kind::Resolved, rng_state: rng.state as i64, match_id: String::new(), map_seed: input.map_seed, wind_x: input.wind_x, wind_y: input.wind_y,
        hp_a: if hp_a < 0 { 0 } else { hp_a }, hp_b: if hp_b < 0 { 0 } else { hp_b }, barricade_a: bar_a, barricade_b: bar_b,
        mist_a_left: out_mist.a_left, mist_a_used: out_mist.a_used, mist_b_left: out_mist.b_left, mist_b_used: out_mist.b_used,
        effect: effect_out(out_w.effect), effect_turns: out_w.turns, effect_seed: out_w.seed as i64, last_global: last_global_out(out_w.last_global),
        last_sky: last_sky_out(out_w.last_sky), tornado_cd: out_w.tornado_cd, sky_cd: out_w.sky_cd,
        next_team: team_out(next.team), next_shooter: shooter_out(&next), cursor_a: next.cursor_a, cursor_b: next.cursor_b, skip_a: next.skip_a, skip_b: next.skip_b,
        winner: winner_out(winner), dragon_hit: if won { false } else { dragon_hit }, exits, arrivals, lead: duration as u64,
        stat_hits: if hit { 1 } else { 0 }, stat_crits: if proc_ != 0 { 1 } else { 0 }, stat_damage: dealt,
        shot_weapon: weapon_out(weapon), shot_angle: am, shot_power: pm, shot_hit_team: hit_team_out(if hit { r.hit_team } else { 2 }),
        shot_hit_part: part_out(if hit { r.part } else { 0 }), shot_miss: miss_out(r.miss), shot_damage: dealt, shot_critical: hit && r.part == 3,
        shot_proc: proc_out(proc_), shot_barricade_team: bar_team_out(if r.miss == 7 { r.barricade_team } else { 2 }),
        shot_last_stand_team: stand_team_out(st), shot_impact_x: ixm, shot_impact_y: iym, shot_duration: duration, shot_dragon_clock: clock,
    })
}

/// Damage a castle honoring the guaranteed 1-HP Last Stand (once, while Arcane Mist was never used, effects on).
/// Returns (new hp, whether Last Stand triggered).
pub fn damage_castle(hp: i64, amount: i64, mist_used: i64, effects_on: bool) -> (r: (i64, bool))
    requires 0 <= hp <= 100000, 0 <= amount <= 10000,
    ensures 0 <= r.0 <= hp,
{
    let left = if amount >= hp { 0 } else { hp - amount };
    if left <= 0 && hp > 0 && mist_used == 0 && effects_on { (1, true) } else { (left, false) }
}

}
}
impl Input_kind {
    const PAYLOAD: usize = aligned(1, <Self as Crosses>::ALIGN);
}
impl Crosses for Input_kind {
    const FLAT: usize = 1 + 0;
    const ALIGN: usize = 1;
    const SIZE: usize = aligned(aligned(1, Self::ALIGN) + 0, Self::ALIGN);
    unsafe fn from_flat(flat: &[u64]) -> Self { unsafe { match flat[0] as u8 { 0 => Self::AskShot,
1 => Self::AskStart,
2 => Self::AskAiShot,
3 => Self::AskAdvance,
 _ => core::arch::wasm32::unreachable() } } }
    unsafe fn load(from: *const u8) -> Self { unsafe { match *from { 0 => Self::AskShot,
1 => Self::AskStart,
2 => Self::AskAiShot,
3 => Self::AskAdvance,
 _ => core::arch::wasm32::unreachable() } } }
    unsafe fn store(self, to: *mut u8) { unsafe { match self { Self::AskShot => { *to = 0; }
Self::AskStart => { *to = 1; }
Self::AskAiShot => { *to = 2; }
Self::AskAdvance => { *to = 3; }
 } } }
}
impl Input_effect {
    const PAYLOAD: usize = aligned(1, <Self as Crosses>::ALIGN);
}
impl Crosses for Input_effect {
    const FLAT: usize = 1 + 0;
    const ALIGN: usize = 1;
    const SIZE: usize = aligned(aligned(1, Self::ALIGN) + 0, Self::ALIGN);
    unsafe fn from_flat(flat: &[u64]) -> Self { unsafe { match flat[0] as u8 { 0 => Self::Tornado,
1 => Self::DarkMoon,
2 => Self::NoEffect,
3 => Self::BloodMoon,
4 => Self::HeavyStorm,
5 => Self::RiverDragon,
6 => Self::LightningStorm,
 _ => core::arch::wasm32::unreachable() } } }
    unsafe fn load(from: *const u8) -> Self { unsafe { match *from { 0 => Self::Tornado,
1 => Self::DarkMoon,
2 => Self::NoEffect,
3 => Self::BloodMoon,
4 => Self::HeavyStorm,
5 => Self::RiverDragon,
6 => Self::LightningStorm,
 _ => core::arch::wasm32::unreachable() } } }
    unsafe fn store(self, to: *mut u8) { unsafe { match self { Self::Tornado => { *to = 0; }
Self::DarkMoon => { *to = 1; }
Self::NoEffect => { *to = 2; }
Self::BloodMoon => { *to = 3; }
Self::HeavyStorm => { *to = 4; }
Self::RiverDragon => { *to = 5; }
Self::LightningStorm => { *to = 6; }
 } } }
}
impl Input_p_team_value {
    const PAYLOAD: usize = aligned(1, <Self as Crosses>::ALIGN);
}
impl Crosses for Input_p_team_value {
    const FLAT: usize = 1 + 0;
    const ALIGN: usize = 1;
    const SIZE: usize = aligned(aligned(1, Self::ALIGN) + 0, Self::ALIGN);
    unsafe fn from_flat(flat: &[u64]) -> Self { unsafe { match flat[0] as u8 { 0 => Self::TeamA,
1 => Self::TeamB,
 _ => core::arch::wasm32::unreachable() } } }
    unsafe fn load(from: *const u8) -> Self { unsafe { match *from { 0 => Self::TeamA,
1 => Self::TeamB,
 _ => core::arch::wasm32::unreachable() } } }
    unsafe fn store(self, to: *mut u8) { unsafe { match self { Self::TeamA => { *to = 0; }
Self::TeamB => { *to = 1; }
 } } }
}
impl Input_weapon {
    const PAYLOAD: usize = aligned(1, <Self as Crosses>::ALIGN);
}
impl Crosses for Input_weapon {
    const FLAT: usize = 1 + 0;
    const ALIGN: usize = 1;
    const SIZE: usize = aligned(aligned(1, Self::ALIGN) + 0, Self::ALIGN);
    unsafe fn from_flat(flat: &[u64]) -> Self { unsafe { match flat[0] as u8 { 0 => Self::DragonStrike,
1 => Self::BallistaArrow,
2 => Self::ArcaneFireball,
3 => Self::CatapultBoulder,
 _ => core::arch::wasm32::unreachable() } } }
    unsafe fn load(from: *const u8) -> Self { unsafe { match *from { 0 => Self::DragonStrike,
1 => Self::BallistaArrow,
2 => Self::ArcaneFireball,
3 => Self::CatapultBoulder,
 _ => core::arch::wasm32::unreachable() } } }
    unsafe fn store(self, to: *mut u8) { unsafe { match self { Self::DragonStrike => { *to = 0; }
Self::BallistaArrow => { *to = 1; }
Self::ArcaneFireball => { *to = 2; }
Self::CatapultBoulder => { *to = 3; }
 } } }
}
impl Input_ai_team_Some {
    const PAYLOAD: usize = aligned(1, <Self as Crosses>::ALIGN);
}
impl Crosses for Input_ai_team_Some {
    const FLAT: usize = 1 + 0;
    const ALIGN: usize = 1;
    const SIZE: usize = aligned(aligned(1, Self::ALIGN) + 0, Self::ALIGN);
    unsafe fn from_flat(flat: &[u64]) -> Self { unsafe { match flat[0] as u8 { 0 => Self::TeamA,
1 => Self::TeamB,
 _ => core::arch::wasm32::unreachable() } } }
    unsafe fn load(from: *const u8) -> Self { unsafe { match *from { 0 => Self::TeamA,
1 => Self::TeamB,
 _ => core::arch::wasm32::unreachable() } } }
    unsafe fn store(self, to: *mut u8) { unsafe { match self { Self::TeamA => { *to = 0; }
Self::TeamB => { *to = 1; }
 } } }
}
impl Input_ai_team {
    const PAYLOAD: usize = aligned(1, <Self as Crosses>::ALIGN);
}
impl Crosses for Input_ai_team {
    const FLAT: usize = 1 + largest(0, <Input_ai_team_Some as Crosses>::FLAT);
    const ALIGN: usize = largest(1, <Input_ai_team_Some as Crosses>::ALIGN);
    const SIZE: usize = aligned(aligned(1, Self::ALIGN) + largest(0, <Input_ai_team_Some as Crosses>::SIZE), Self::ALIGN);
    unsafe fn from_flat(flat: &[u64]) -> Self { unsafe { match flat[0] as u8 { 0 => Self::None,
1 => Self::Some(<Input_ai_team_Some as Crosses>::from_flat(&flat[1..])),
 _ => core::arch::wasm32::unreachable() } } }
    unsafe fn load(from: *const u8) -> Self { unsafe { match *from { 0 => Self::None,
1 => Self::Some(<Input_ai_team_Some as Crosses>::load(from.add(Self::PAYLOAD))),
 _ => core::arch::wasm32::unreachable() } } }
    unsafe fn store(self, to: *mut u8) { unsafe { match self { Self::None => { *to = 0; }
Self::Some(held) => { *to = 1; held.store(to.add(Self::PAYLOAD)); }
 } } }
}
impl Input_shooter {
    const PAYLOAD: usize = aligned(1, <Self as Crosses>::ALIGN);
}
impl Crosses for Input_shooter {
    const FLAT: usize = 1 + largest(0, <String as Crosses>::FLAT);
    const ALIGN: usize = largest(1, <String as Crosses>::ALIGN);
    const SIZE: usize = aligned(aligned(1, Self::ALIGN) + largest(0, <String as Crosses>::SIZE), Self::ALIGN);
    unsafe fn from_flat(flat: &[u64]) -> Self { unsafe { match flat[0] as u8 { 0 => Self::Bot,
1 => Self::Human(<String as Crosses>::from_flat(&flat[1..])),
2 => Self::NoShooter,
 _ => core::arch::wasm32::unreachable() } } }
    unsafe fn load(from: *const u8) -> Self { unsafe { match *from { 0 => Self::Bot,
1 => Self::Human(<String as Crosses>::load(from.add(Self::PAYLOAD))),
2 => Self::NoShooter,
 _ => core::arch::wasm32::unreachable() } } }
    unsafe fn store(self, to: *mut u8) { unsafe { match self { Self::Bot => { *to = 0; }
Self::Human(held) => { *to = 1; held.store(to.add(Self::PAYLOAD)); }
Self::NoShooter => { *to = 2; }
 } } }
}
impl Input_last_sky {
    const PAYLOAD: usize = aligned(1, <Self as Crosses>::ALIGN);
}
impl Crosses for Input_last_sky {
    const FLAT: usize = 1 + 0;
    const ALIGN: usize = 1;
    const SIZE: usize = aligned(aligned(1, Self::ALIGN) + 0, Self::ALIGN);
    unsafe fn from_flat(flat: &[u64]) -> Self { unsafe { match flat[0] as u8 { 0 => Self::Tornado,
1 => Self::DarkMoon,
2 => Self::NoEffect,
3 => Self::BloodMoon,
4 => Self::HeavyStorm,
5 => Self::RiverDragon,
6 => Self::LightningStorm,
 _ => core::arch::wasm32::unreachable() } } }
    unsafe fn load(from: *const u8) -> Self { unsafe { match *from { 0 => Self::Tornado,
1 => Self::DarkMoon,
2 => Self::NoEffect,
3 => Self::BloodMoon,
4 => Self::HeavyStorm,
5 => Self::RiverDragon,
6 => Self::LightningStorm,
 _ => core::arch::wasm32::unreachable() } } }
    unsafe fn store(self, to: *mut u8) { unsafe { match self { Self::Tornado => { *to = 0; }
Self::DarkMoon => { *to = 1; }
Self::NoEffect => { *to = 2; }
Self::BloodMoon => { *to = 3; }
Self::HeavyStorm => { *to = 4; }
Self::RiverDragon => { *to = 5; }
Self::LightningStorm => { *to = 6; }
 } } }
}
impl Input_turn_team {
    const PAYLOAD: usize = aligned(1, <Self as Crosses>::ALIGN);
}
impl Crosses for Input_turn_team {
    const FLAT: usize = 1 + 0;
    const ALIGN: usize = 1;
    const SIZE: usize = aligned(aligned(1, Self::ALIGN) + 0, Self::ALIGN);
    unsafe fn from_flat(flat: &[u64]) -> Self { unsafe { match flat[0] as u8 { 0 => Self::TeamA,
1 => Self::TeamB,
 _ => core::arch::wasm32::unreachable() } } }
    unsafe fn load(from: *const u8) -> Self { unsafe { match *from { 0 => Self::TeamA,
1 => Self::TeamB,
 _ => core::arch::wasm32::unreachable() } } }
    unsafe fn store(self, to: *mut u8) { unsafe { match self { Self::TeamA => { *to = 0; }
Self::TeamB => { *to = 1; }
 } } }
}
impl Input_last_global {
    const PAYLOAD: usize = aligned(1, <Self as Crosses>::ALIGN);
}
impl Crosses for Input_last_global {
    const FLAT: usize = 1 + 0;
    const ALIGN: usize = 1;
    const SIZE: usize = aligned(aligned(1, Self::ALIGN) + 0, Self::ALIGN);
    unsafe fn from_flat(flat: &[u64]) -> Self { unsafe { match flat[0] as u8 { 0 => Self::Tornado,
1 => Self::DarkMoon,
2 => Self::NoEffect,
3 => Self::BloodMoon,
4 => Self::HeavyStorm,
5 => Self::RiverDragon,
6 => Self::LightningStorm,
 _ => core::arch::wasm32::unreachable() } } }
    unsafe fn load(from: *const u8) -> Self { unsafe { match *from { 0 => Self::Tornado,
1 => Self::DarkMoon,
2 => Self::NoEffect,
3 => Self::BloodMoon,
4 => Self::HeavyStorm,
5 => Self::RiverDragon,
6 => Self::LightningStorm,
 _ => core::arch::wasm32::unreachable() } } }
    unsafe fn store(self, to: *mut u8) { unsafe { match self { Self::Tornado => { *to = 0; }
Self::DarkMoon => { *to = 1; }
Self::NoEffect => { *to = 2; }
Self::BloodMoon => { *to = 3; }
Self::HeavyStorm => { *to = 4; }
Self::RiverDragon => { *to = 5; }
Self::LightningStorm => { *to = 6; }
 } } }
}
impl Crosses for Input {
    const FLAT: usize = <i64 as Crosses>::FLAT + <i64 as Crosses>::FLAT + <i64 as Crosses>::FLAT + <Input_kind as Crosses>::FLAT + <Input_effect as Crosses>::FLAT + <i64 as Crosses>::FLAT + <Vec<(String, Input_p_team_value)> as Crosses>::FLAT + <i64 as Crosses>::FLAT + <i64 as Crosses>::FLAT + <i64 as Crosses>::FLAT + <Input_weapon as Crosses>::FLAT + <i64 as Crosses>::FLAT + <i64 as Crosses>::FLAT + <Input_ai_team as Crosses>::FLAT + <Input_shooter as Crosses>::FLAT + <i64 as Crosses>::FLAT + <i64 as Crosses>::FLAT + <i64 as Crosses>::FLAT + <Input_last_sky as Crosses>::FLAT + <i64 as Crosses>::FLAT + <Vec<(String, i64)> as Crosses>::FLAT + <Vec<(String, bool)> as Crosses>::FLAT + <i64 as Crosses>::FLAT + <Input_turn_team as Crosses>::FLAT + <i64 as Crosses>::FLAT + <i64 as Crosses>::FLAT + <i64 as Crosses>::FLAT + <bool as Crosses>::FLAT + <bool as Crosses>::FLAT + <i64 as Crosses>::FLAT + <Input_last_global as Crosses>::FLAT + <i64 as Crosses>::FLAT + <i64 as Crosses>::FLAT + <i64 as Crosses>::FLAT + <i64 as Crosses>::FLAT + <i64 as Crosses>::FLAT + <i64 as Crosses>::FLAT + <bool as Crosses>::FLAT + <i64 as Crosses>::FLAT + <bool as Crosses>::FLAT;
    const ALIGN: usize = largest(largest(largest(largest(largest(largest(largest(largest(largest(largest(largest(largest(largest(largest(largest(largest(largest(largest(largest(largest(largest(largest(largest(largest(largest(largest(largest(largest(largest(largest(largest(largest(largest(largest(largest(largest(largest(largest(largest(largest(1, <i64 as Crosses>::ALIGN), <i64 as Crosses>::ALIGN), <i64 as Crosses>::ALIGN), <Input_kind as Crosses>::ALIGN), <Input_effect as Crosses>::ALIGN), <i64 as Crosses>::ALIGN), <Vec<(String, Input_p_team_value)> as Crosses>::ALIGN), <i64 as Crosses>::ALIGN), <i64 as Crosses>::ALIGN), <i64 as Crosses>::ALIGN), <Input_weapon as Crosses>::ALIGN), <i64 as Crosses>::ALIGN), <i64 as Crosses>::ALIGN), <Input_ai_team as Crosses>::ALIGN), <Input_shooter as Crosses>::ALIGN), <i64 as Crosses>::ALIGN), <i64 as Crosses>::ALIGN), <i64 as Crosses>::ALIGN), <Input_last_sky as Crosses>::ALIGN), <i64 as Crosses>::ALIGN), <Vec<(String, i64)> as Crosses>::ALIGN), <Vec<(String, bool)> as Crosses>::ALIGN), <i64 as Crosses>::ALIGN), <Input_turn_team as Crosses>::ALIGN), <i64 as Crosses>::ALIGN), <i64 as Crosses>::ALIGN), <i64 as Crosses>::ALIGN), <bool as Crosses>::ALIGN), <bool as Crosses>::ALIGN), <i64 as Crosses>::ALIGN), <Input_last_global as Crosses>::ALIGN), <i64 as Crosses>::ALIGN), <i64 as Crosses>::ALIGN), <i64 as Crosses>::ALIGN), <i64 as Crosses>::ALIGN), <i64 as Crosses>::ALIGN), <i64 as Crosses>::ALIGN), <bool as Crosses>::ALIGN), <i64 as Crosses>::ALIGN), <bool as Crosses>::ALIGN);
    const SIZE: usize = aligned(aligned(aligned(aligned(aligned(aligned(aligned(aligned(aligned(aligned(aligned(aligned(aligned(aligned(aligned(aligned(aligned(aligned(aligned(aligned(aligned(aligned(aligned(aligned(aligned(aligned(aligned(aligned(aligned(aligned(aligned(aligned(aligned(aligned(aligned(aligned(aligned(aligned(aligned(aligned(aligned(0, <i64 as Crosses>::ALIGN) + <i64 as Crosses>::SIZE, <i64 as Crosses>::ALIGN) + <i64 as Crosses>::SIZE, <i64 as Crosses>::ALIGN) + <i64 as Crosses>::SIZE, <Input_kind as Crosses>::ALIGN) + <Input_kind as Crosses>::SIZE, <Input_effect as Crosses>::ALIGN) + <Input_effect as Crosses>::SIZE, <i64 as Crosses>::ALIGN) + <i64 as Crosses>::SIZE, <Vec<(String, Input_p_team_value)> as Crosses>::ALIGN) + <Vec<(String, Input_p_team_value)> as Crosses>::SIZE, <i64 as Crosses>::ALIGN) + <i64 as Crosses>::SIZE, <i64 as Crosses>::ALIGN) + <i64 as Crosses>::SIZE, <i64 as Crosses>::ALIGN) + <i64 as Crosses>::SIZE, <Input_weapon as Crosses>::ALIGN) + <Input_weapon as Crosses>::SIZE, <i64 as Crosses>::ALIGN) + <i64 as Crosses>::SIZE, <i64 as Crosses>::ALIGN) + <i64 as Crosses>::SIZE, <Input_ai_team as Crosses>::ALIGN) + <Input_ai_team as Crosses>::SIZE, <Input_shooter as Crosses>::ALIGN) + <Input_shooter as Crosses>::SIZE, <i64 as Crosses>::ALIGN) + <i64 as Crosses>::SIZE, <i64 as Crosses>::ALIGN) + <i64 as Crosses>::SIZE, <i64 as Crosses>::ALIGN) + <i64 as Crosses>::SIZE, <Input_last_sky as Crosses>::ALIGN) + <Input_last_sky as Crosses>::SIZE, <i64 as Crosses>::ALIGN) + <i64 as Crosses>::SIZE, <Vec<(String, i64)> as Crosses>::ALIGN) + <Vec<(String, i64)> as Crosses>::SIZE, <Vec<(String, bool)> as Crosses>::ALIGN) + <Vec<(String, bool)> as Crosses>::SIZE, <i64 as Crosses>::ALIGN) + <i64 as Crosses>::SIZE, <Input_turn_team as Crosses>::ALIGN) + <Input_turn_team as Crosses>::SIZE, <i64 as Crosses>::ALIGN) + <i64 as Crosses>::SIZE, <i64 as Crosses>::ALIGN) + <i64 as Crosses>::SIZE, <i64 as Crosses>::ALIGN) + <i64 as Crosses>::SIZE, <bool as Crosses>::ALIGN) + <bool as Crosses>::SIZE, <bool as Crosses>::ALIGN) + <bool as Crosses>::SIZE, <i64 as Crosses>::ALIGN) + <i64 as Crosses>::SIZE, <Input_last_global as Crosses>::ALIGN) + <Input_last_global as Crosses>::SIZE, <i64 as Crosses>::ALIGN) + <i64 as Crosses>::SIZE, <i64 as Crosses>::ALIGN) + <i64 as Crosses>::SIZE, <i64 as Crosses>::ALIGN) + <i64 as Crosses>::SIZE, <i64 as Crosses>::ALIGN) + <i64 as Crosses>::SIZE, <i64 as Crosses>::ALIGN) + <i64 as Crosses>::SIZE, <i64 as Crosses>::ALIGN) + <i64 as Crosses>::SIZE, <bool as Crosses>::ALIGN) + <bool as Crosses>::SIZE, <i64 as Crosses>::ALIGN) + <i64 as Crosses>::SIZE, <bool as Crosses>::ALIGN) + <bool as Crosses>::SIZE, Self::ALIGN);
    unsafe fn from_flat(flat: &[u64]) -> Self { unsafe { let mut at = 0;
let f0 = <i64 as Crosses>::from_flat(&flat[at..]); at += <i64 as Crosses>::FLAT;
let f1 = <i64 as Crosses>::from_flat(&flat[at..]); at += <i64 as Crosses>::FLAT;
let f2 = <i64 as Crosses>::from_flat(&flat[at..]); at += <i64 as Crosses>::FLAT;
let f3 = <Input_kind as Crosses>::from_flat(&flat[at..]); at += <Input_kind as Crosses>::FLAT;
let f4 = <Input_effect as Crosses>::from_flat(&flat[at..]); at += <Input_effect as Crosses>::FLAT;
let f5 = <i64 as Crosses>::from_flat(&flat[at..]); at += <i64 as Crosses>::FLAT;
let f6 = <Vec<(String, Input_p_team_value)> as Crosses>::from_flat(&flat[at..]); at += <Vec<(String, Input_p_team_value)> as Crosses>::FLAT;
let f7 = <i64 as Crosses>::from_flat(&flat[at..]); at += <i64 as Crosses>::FLAT;
let f8 = <i64 as Crosses>::from_flat(&flat[at..]); at += <i64 as Crosses>::FLAT;
let f9 = <i64 as Crosses>::from_flat(&flat[at..]); at += <i64 as Crosses>::FLAT;
let f10 = <Input_weapon as Crosses>::from_flat(&flat[at..]); at += <Input_weapon as Crosses>::FLAT;
let f11 = <i64 as Crosses>::from_flat(&flat[at..]); at += <i64 as Crosses>::FLAT;
let f12 = <i64 as Crosses>::from_flat(&flat[at..]); at += <i64 as Crosses>::FLAT;
let f13 = <Input_ai_team as Crosses>::from_flat(&flat[at..]); at += <Input_ai_team as Crosses>::FLAT;
let f14 = <Input_shooter as Crosses>::from_flat(&flat[at..]); at += <Input_shooter as Crosses>::FLAT;
let f15 = <i64 as Crosses>::from_flat(&flat[at..]); at += <i64 as Crosses>::FLAT;
let f16 = <i64 as Crosses>::from_flat(&flat[at..]); at += <i64 as Crosses>::FLAT;
let f17 = <i64 as Crosses>::from_flat(&flat[at..]); at += <i64 as Crosses>::FLAT;
let f18 = <Input_last_sky as Crosses>::from_flat(&flat[at..]); at += <Input_last_sky as Crosses>::FLAT;
let f19 = <i64 as Crosses>::from_flat(&flat[at..]); at += <i64 as Crosses>::FLAT;
let f20 = <Vec<(String, i64)> as Crosses>::from_flat(&flat[at..]); at += <Vec<(String, i64)> as Crosses>::FLAT;
let f21 = <Vec<(String, bool)> as Crosses>::from_flat(&flat[at..]); at += <Vec<(String, bool)> as Crosses>::FLAT;
let f22 = <i64 as Crosses>::from_flat(&flat[at..]); at += <i64 as Crosses>::FLAT;
let f23 = <Input_turn_team as Crosses>::from_flat(&flat[at..]); at += <Input_turn_team as Crosses>::FLAT;
let f24 = <i64 as Crosses>::from_flat(&flat[at..]); at += <i64 as Crosses>::FLAT;
let f25 = <i64 as Crosses>::from_flat(&flat[at..]); at += <i64 as Crosses>::FLAT;
let f26 = <i64 as Crosses>::from_flat(&flat[at..]); at += <i64 as Crosses>::FLAT;
let f27 = <bool as Crosses>::from_flat(&flat[at..]); at += <bool as Crosses>::FLAT;
let f28 = <bool as Crosses>::from_flat(&flat[at..]); at += <bool as Crosses>::FLAT;
let f29 = <i64 as Crosses>::from_flat(&flat[at..]); at += <i64 as Crosses>::FLAT;
let f30 = <Input_last_global as Crosses>::from_flat(&flat[at..]); at += <Input_last_global as Crosses>::FLAT;
let f31 = <i64 as Crosses>::from_flat(&flat[at..]); at += <i64 as Crosses>::FLAT;
let f32 = <i64 as Crosses>::from_flat(&flat[at..]); at += <i64 as Crosses>::FLAT;
let f33 = <i64 as Crosses>::from_flat(&flat[at..]); at += <i64 as Crosses>::FLAT;
let f34 = <i64 as Crosses>::from_flat(&flat[at..]); at += <i64 as Crosses>::FLAT;
let f35 = <i64 as Crosses>::from_flat(&flat[at..]); at += <i64 as Crosses>::FLAT;
let f36 = <i64 as Crosses>::from_flat(&flat[at..]); at += <i64 as Crosses>::FLAT;
let f37 = <bool as Crosses>::from_flat(&flat[at..]); at += <bool as Crosses>::FLAT;
let f38 = <i64 as Crosses>::from_flat(&flat[at..]); at += <i64 as Crosses>::FLAT;
let f39 = <bool as Crosses>::from_flat(&flat[at..]); at += <bool as Crosses>::FLAT;
 let _ = at; Self { now: f0, hp_a: f1, hp_b: f2, kind: f3, effect: f4, max_hp: f5, p_team: f6, skip_a: f7, skip_b: f8, sky_cd: f9, weapon: f10, wind_x: f11, wind_y: f12, ai_team: f13, shooter: f14, turn_no: f15, cursor_a: f16, cursor_b: f17, last_sky: f18, map_seed: f19, p_joined: f20, p_online: f21, rng_state: f22, turn_team: f23, started_at: f24, tornado_cd: f25, angle_milli: f26, barricade_a: f27, barricade_b: f28, effect_seed: f29, last_global: f30, mist_a_left: f31, mist_a_used: f32, mist_b_left: f33, mist_b_used: f34, power_milli: f35, effect_turns: f36, wind_enabled: f37, castle_max_hp: f38, effects_enabled: f39 } } }
    unsafe fn load(from: *const u8) -> Self { unsafe { let mut offset = 0;
offset = aligned(offset, <i64 as Crosses>::ALIGN); let f0 = <i64 as Crosses>::load(from.add(offset)); offset += <i64 as Crosses>::SIZE;
offset = aligned(offset, <i64 as Crosses>::ALIGN); let f1 = <i64 as Crosses>::load(from.add(offset)); offset += <i64 as Crosses>::SIZE;
offset = aligned(offset, <i64 as Crosses>::ALIGN); let f2 = <i64 as Crosses>::load(from.add(offset)); offset += <i64 as Crosses>::SIZE;
offset = aligned(offset, <Input_kind as Crosses>::ALIGN); let f3 = <Input_kind as Crosses>::load(from.add(offset)); offset += <Input_kind as Crosses>::SIZE;
offset = aligned(offset, <Input_effect as Crosses>::ALIGN); let f4 = <Input_effect as Crosses>::load(from.add(offset)); offset += <Input_effect as Crosses>::SIZE;
offset = aligned(offset, <i64 as Crosses>::ALIGN); let f5 = <i64 as Crosses>::load(from.add(offset)); offset += <i64 as Crosses>::SIZE;
offset = aligned(offset, <Vec<(String, Input_p_team_value)> as Crosses>::ALIGN); let f6 = <Vec<(String, Input_p_team_value)> as Crosses>::load(from.add(offset)); offset += <Vec<(String, Input_p_team_value)> as Crosses>::SIZE;
offset = aligned(offset, <i64 as Crosses>::ALIGN); let f7 = <i64 as Crosses>::load(from.add(offset)); offset += <i64 as Crosses>::SIZE;
offset = aligned(offset, <i64 as Crosses>::ALIGN); let f8 = <i64 as Crosses>::load(from.add(offset)); offset += <i64 as Crosses>::SIZE;
offset = aligned(offset, <i64 as Crosses>::ALIGN); let f9 = <i64 as Crosses>::load(from.add(offset)); offset += <i64 as Crosses>::SIZE;
offset = aligned(offset, <Input_weapon as Crosses>::ALIGN); let f10 = <Input_weapon as Crosses>::load(from.add(offset)); offset += <Input_weapon as Crosses>::SIZE;
offset = aligned(offset, <i64 as Crosses>::ALIGN); let f11 = <i64 as Crosses>::load(from.add(offset)); offset += <i64 as Crosses>::SIZE;
offset = aligned(offset, <i64 as Crosses>::ALIGN); let f12 = <i64 as Crosses>::load(from.add(offset)); offset += <i64 as Crosses>::SIZE;
offset = aligned(offset, <Input_ai_team as Crosses>::ALIGN); let f13 = <Input_ai_team as Crosses>::load(from.add(offset)); offset += <Input_ai_team as Crosses>::SIZE;
offset = aligned(offset, <Input_shooter as Crosses>::ALIGN); let f14 = <Input_shooter as Crosses>::load(from.add(offset)); offset += <Input_shooter as Crosses>::SIZE;
offset = aligned(offset, <i64 as Crosses>::ALIGN); let f15 = <i64 as Crosses>::load(from.add(offset)); offset += <i64 as Crosses>::SIZE;
offset = aligned(offset, <i64 as Crosses>::ALIGN); let f16 = <i64 as Crosses>::load(from.add(offset)); offset += <i64 as Crosses>::SIZE;
offset = aligned(offset, <i64 as Crosses>::ALIGN); let f17 = <i64 as Crosses>::load(from.add(offset)); offset += <i64 as Crosses>::SIZE;
offset = aligned(offset, <Input_last_sky as Crosses>::ALIGN); let f18 = <Input_last_sky as Crosses>::load(from.add(offset)); offset += <Input_last_sky as Crosses>::SIZE;
offset = aligned(offset, <i64 as Crosses>::ALIGN); let f19 = <i64 as Crosses>::load(from.add(offset)); offset += <i64 as Crosses>::SIZE;
offset = aligned(offset, <Vec<(String, i64)> as Crosses>::ALIGN); let f20 = <Vec<(String, i64)> as Crosses>::load(from.add(offset)); offset += <Vec<(String, i64)> as Crosses>::SIZE;
offset = aligned(offset, <Vec<(String, bool)> as Crosses>::ALIGN); let f21 = <Vec<(String, bool)> as Crosses>::load(from.add(offset)); offset += <Vec<(String, bool)> as Crosses>::SIZE;
offset = aligned(offset, <i64 as Crosses>::ALIGN); let f22 = <i64 as Crosses>::load(from.add(offset)); offset += <i64 as Crosses>::SIZE;
offset = aligned(offset, <Input_turn_team as Crosses>::ALIGN); let f23 = <Input_turn_team as Crosses>::load(from.add(offset)); offset += <Input_turn_team as Crosses>::SIZE;
offset = aligned(offset, <i64 as Crosses>::ALIGN); let f24 = <i64 as Crosses>::load(from.add(offset)); offset += <i64 as Crosses>::SIZE;
offset = aligned(offset, <i64 as Crosses>::ALIGN); let f25 = <i64 as Crosses>::load(from.add(offset)); offset += <i64 as Crosses>::SIZE;
offset = aligned(offset, <i64 as Crosses>::ALIGN); let f26 = <i64 as Crosses>::load(from.add(offset)); offset += <i64 as Crosses>::SIZE;
offset = aligned(offset, <bool as Crosses>::ALIGN); let f27 = <bool as Crosses>::load(from.add(offset)); offset += <bool as Crosses>::SIZE;
offset = aligned(offset, <bool as Crosses>::ALIGN); let f28 = <bool as Crosses>::load(from.add(offset)); offset += <bool as Crosses>::SIZE;
offset = aligned(offset, <i64 as Crosses>::ALIGN); let f29 = <i64 as Crosses>::load(from.add(offset)); offset += <i64 as Crosses>::SIZE;
offset = aligned(offset, <Input_last_global as Crosses>::ALIGN); let f30 = <Input_last_global as Crosses>::load(from.add(offset)); offset += <Input_last_global as Crosses>::SIZE;
offset = aligned(offset, <i64 as Crosses>::ALIGN); let f31 = <i64 as Crosses>::load(from.add(offset)); offset += <i64 as Crosses>::SIZE;
offset = aligned(offset, <i64 as Crosses>::ALIGN); let f32 = <i64 as Crosses>::load(from.add(offset)); offset += <i64 as Crosses>::SIZE;
offset = aligned(offset, <i64 as Crosses>::ALIGN); let f33 = <i64 as Crosses>::load(from.add(offset)); offset += <i64 as Crosses>::SIZE;
offset = aligned(offset, <i64 as Crosses>::ALIGN); let f34 = <i64 as Crosses>::load(from.add(offset)); offset += <i64 as Crosses>::SIZE;
offset = aligned(offset, <i64 as Crosses>::ALIGN); let f35 = <i64 as Crosses>::load(from.add(offset)); offset += <i64 as Crosses>::SIZE;
offset = aligned(offset, <i64 as Crosses>::ALIGN); let f36 = <i64 as Crosses>::load(from.add(offset)); offset += <i64 as Crosses>::SIZE;
offset = aligned(offset, <bool as Crosses>::ALIGN); let f37 = <bool as Crosses>::load(from.add(offset)); offset += <bool as Crosses>::SIZE;
offset = aligned(offset, <i64 as Crosses>::ALIGN); let f38 = <i64 as Crosses>::load(from.add(offset)); offset += <i64 as Crosses>::SIZE;
offset = aligned(offset, <bool as Crosses>::ALIGN); let f39 = <bool as Crosses>::load(from.add(offset)); offset += <bool as Crosses>::SIZE;
 let _ = offset; let _ = from; Self { now: f0, hp_a: f1, hp_b: f2, kind: f3, effect: f4, max_hp: f5, p_team: f6, skip_a: f7, skip_b: f8, sky_cd: f9, weapon: f10, wind_x: f11, wind_y: f12, ai_team: f13, shooter: f14, turn_no: f15, cursor_a: f16, cursor_b: f17, last_sky: f18, map_seed: f19, p_joined: f20, p_online: f21, rng_state: f22, turn_team: f23, started_at: f24, tornado_cd: f25, angle_milli: f26, barricade_a: f27, barricade_b: f28, effect_seed: f29, last_global: f30, mist_a_left: f31, mist_a_used: f32, mist_b_left: f33, mist_b_used: f34, power_milli: f35, effect_turns: f36, wind_enabled: f37, castle_max_hp: f38, effects_enabled: f39 } } }
    unsafe fn store(self, to: *mut u8) { unsafe { let mut offset = 0;
offset = aligned(offset, <i64 as Crosses>::ALIGN); self.now.store(to.add(offset)); offset += <i64 as Crosses>::SIZE;
offset = aligned(offset, <i64 as Crosses>::ALIGN); self.hp_a.store(to.add(offset)); offset += <i64 as Crosses>::SIZE;
offset = aligned(offset, <i64 as Crosses>::ALIGN); self.hp_b.store(to.add(offset)); offset += <i64 as Crosses>::SIZE;
offset = aligned(offset, <Input_kind as Crosses>::ALIGN); self.kind.store(to.add(offset)); offset += <Input_kind as Crosses>::SIZE;
offset = aligned(offset, <Input_effect as Crosses>::ALIGN); self.effect.store(to.add(offset)); offset += <Input_effect as Crosses>::SIZE;
offset = aligned(offset, <i64 as Crosses>::ALIGN); self.max_hp.store(to.add(offset)); offset += <i64 as Crosses>::SIZE;
offset = aligned(offset, <Vec<(String, Input_p_team_value)> as Crosses>::ALIGN); self.p_team.store(to.add(offset)); offset += <Vec<(String, Input_p_team_value)> as Crosses>::SIZE;
offset = aligned(offset, <i64 as Crosses>::ALIGN); self.skip_a.store(to.add(offset)); offset += <i64 as Crosses>::SIZE;
offset = aligned(offset, <i64 as Crosses>::ALIGN); self.skip_b.store(to.add(offset)); offset += <i64 as Crosses>::SIZE;
offset = aligned(offset, <i64 as Crosses>::ALIGN); self.sky_cd.store(to.add(offset)); offset += <i64 as Crosses>::SIZE;
offset = aligned(offset, <Input_weapon as Crosses>::ALIGN); self.weapon.store(to.add(offset)); offset += <Input_weapon as Crosses>::SIZE;
offset = aligned(offset, <i64 as Crosses>::ALIGN); self.wind_x.store(to.add(offset)); offset += <i64 as Crosses>::SIZE;
offset = aligned(offset, <i64 as Crosses>::ALIGN); self.wind_y.store(to.add(offset)); offset += <i64 as Crosses>::SIZE;
offset = aligned(offset, <Input_ai_team as Crosses>::ALIGN); self.ai_team.store(to.add(offset)); offset += <Input_ai_team as Crosses>::SIZE;
offset = aligned(offset, <Input_shooter as Crosses>::ALIGN); self.shooter.store(to.add(offset)); offset += <Input_shooter as Crosses>::SIZE;
offset = aligned(offset, <i64 as Crosses>::ALIGN); self.turn_no.store(to.add(offset)); offset += <i64 as Crosses>::SIZE;
offset = aligned(offset, <i64 as Crosses>::ALIGN); self.cursor_a.store(to.add(offset)); offset += <i64 as Crosses>::SIZE;
offset = aligned(offset, <i64 as Crosses>::ALIGN); self.cursor_b.store(to.add(offset)); offset += <i64 as Crosses>::SIZE;
offset = aligned(offset, <Input_last_sky as Crosses>::ALIGN); self.last_sky.store(to.add(offset)); offset += <Input_last_sky as Crosses>::SIZE;
offset = aligned(offset, <i64 as Crosses>::ALIGN); self.map_seed.store(to.add(offset)); offset += <i64 as Crosses>::SIZE;
offset = aligned(offset, <Vec<(String, i64)> as Crosses>::ALIGN); self.p_joined.store(to.add(offset)); offset += <Vec<(String, i64)> as Crosses>::SIZE;
offset = aligned(offset, <Vec<(String, bool)> as Crosses>::ALIGN); self.p_online.store(to.add(offset)); offset += <Vec<(String, bool)> as Crosses>::SIZE;
offset = aligned(offset, <i64 as Crosses>::ALIGN); self.rng_state.store(to.add(offset)); offset += <i64 as Crosses>::SIZE;
offset = aligned(offset, <Input_turn_team as Crosses>::ALIGN); self.turn_team.store(to.add(offset)); offset += <Input_turn_team as Crosses>::SIZE;
offset = aligned(offset, <i64 as Crosses>::ALIGN); self.started_at.store(to.add(offset)); offset += <i64 as Crosses>::SIZE;
offset = aligned(offset, <i64 as Crosses>::ALIGN); self.tornado_cd.store(to.add(offset)); offset += <i64 as Crosses>::SIZE;
offset = aligned(offset, <i64 as Crosses>::ALIGN); self.angle_milli.store(to.add(offset)); offset += <i64 as Crosses>::SIZE;
offset = aligned(offset, <bool as Crosses>::ALIGN); self.barricade_a.store(to.add(offset)); offset += <bool as Crosses>::SIZE;
offset = aligned(offset, <bool as Crosses>::ALIGN); self.barricade_b.store(to.add(offset)); offset += <bool as Crosses>::SIZE;
offset = aligned(offset, <i64 as Crosses>::ALIGN); self.effect_seed.store(to.add(offset)); offset += <i64 as Crosses>::SIZE;
offset = aligned(offset, <Input_last_global as Crosses>::ALIGN); self.last_global.store(to.add(offset)); offset += <Input_last_global as Crosses>::SIZE;
offset = aligned(offset, <i64 as Crosses>::ALIGN); self.mist_a_left.store(to.add(offset)); offset += <i64 as Crosses>::SIZE;
offset = aligned(offset, <i64 as Crosses>::ALIGN); self.mist_a_used.store(to.add(offset)); offset += <i64 as Crosses>::SIZE;
offset = aligned(offset, <i64 as Crosses>::ALIGN); self.mist_b_left.store(to.add(offset)); offset += <i64 as Crosses>::SIZE;
offset = aligned(offset, <i64 as Crosses>::ALIGN); self.mist_b_used.store(to.add(offset)); offset += <i64 as Crosses>::SIZE;
offset = aligned(offset, <i64 as Crosses>::ALIGN); self.power_milli.store(to.add(offset)); offset += <i64 as Crosses>::SIZE;
offset = aligned(offset, <i64 as Crosses>::ALIGN); self.effect_turns.store(to.add(offset)); offset += <i64 as Crosses>::SIZE;
offset = aligned(offset, <bool as Crosses>::ALIGN); self.wind_enabled.store(to.add(offset)); offset += <bool as Crosses>::SIZE;
offset = aligned(offset, <i64 as Crosses>::ALIGN); self.castle_max_hp.store(to.add(offset)); offset += <i64 as Crosses>::SIZE;
offset = aligned(offset, <bool as Crosses>::ALIGN); self.effects_enabled.store(to.add(offset)); offset += <bool as Crosses>::SIZE;
 let _ = offset; let _ = to; } }
}
impl Answer_kind {
    const PAYLOAD: usize = aligned(1, <Self as Crosses>::ALIGN);
}
impl Crosses for Answer_kind {
    const FLAT: usize = 1 + 0;
    const ALIGN: usize = 1;
    const SIZE: usize = aligned(aligned(1, Self::ALIGN) + 0, Self::ALIGN);
    unsafe fn from_flat(flat: &[u64]) -> Self { unsafe { match flat[0] as u8 { 0 => Self::Started,
1 => Self::Advanced,
2 => Self::Resolved,
 _ => core::arch::wasm32::unreachable() } } }
    unsafe fn load(from: *const u8) -> Self { unsafe { match *from { 0 => Self::Started,
1 => Self::Advanced,
2 => Self::Resolved,
 _ => core::arch::wasm32::unreachable() } } }
    unsafe fn store(self, to: *mut u8) { unsafe { match self { Self::Started => { *to = 0; }
Self::Advanced => { *to = 1; }
Self::Resolved => { *to = 2; }
 } } }
}
impl Answer_effect {
    const PAYLOAD: usize = aligned(1, <Self as Crosses>::ALIGN);
}
impl Crosses for Answer_effect {
    const FLAT: usize = 1 + 0;
    const ALIGN: usize = 1;
    const SIZE: usize = aligned(aligned(1, Self::ALIGN) + 0, Self::ALIGN);
    unsafe fn from_flat(flat: &[u64]) -> Self { unsafe { match flat[0] as u8 { 0 => Self::Tornado,
1 => Self::DarkMoon,
2 => Self::NoEffect,
3 => Self::BloodMoon,
4 => Self::HeavyStorm,
5 => Self::RiverDragon,
6 => Self::LightningStorm,
 _ => core::arch::wasm32::unreachable() } } }
    unsafe fn load(from: *const u8) -> Self { unsafe { match *from { 0 => Self::Tornado,
1 => Self::DarkMoon,
2 => Self::NoEffect,
3 => Self::BloodMoon,
4 => Self::HeavyStorm,
5 => Self::RiverDragon,
6 => Self::LightningStorm,
 _ => core::arch::wasm32::unreachable() } } }
    unsafe fn store(self, to: *mut u8) { unsafe { match self { Self::Tornado => { *to = 0; }
Self::DarkMoon => { *to = 1; }
Self::NoEffect => { *to = 2; }
Self::BloodMoon => { *to = 3; }
Self::HeavyStorm => { *to = 4; }
Self::RiverDragon => { *to = 5; }
Self::LightningStorm => { *to = 6; }
 } } }
}
impl Answer_winner_Some {
    const PAYLOAD: usize = aligned(1, <Self as Crosses>::ALIGN);
}
impl Crosses for Answer_winner_Some {
    const FLAT: usize = 1 + 0;
    const ALIGN: usize = 1;
    const SIZE: usize = aligned(aligned(1, Self::ALIGN) + 0, Self::ALIGN);
    unsafe fn from_flat(flat: &[u64]) -> Self { unsafe { match flat[0] as u8 { 0 => Self::TeamA,
1 => Self::TeamB,
 _ => core::arch::wasm32::unreachable() } } }
    unsafe fn load(from: *const u8) -> Self { unsafe { match *from { 0 => Self::TeamA,
1 => Self::TeamB,
 _ => core::arch::wasm32::unreachable() } } }
    unsafe fn store(self, to: *mut u8) { unsafe { match self { Self::TeamA => { *to = 0; }
Self::TeamB => { *to = 1; }
 } } }
}
impl Answer_winner {
    const PAYLOAD: usize = aligned(1, <Self as Crosses>::ALIGN);
}
impl Crosses for Answer_winner {
    const FLAT: usize = 1 + largest(0, <Answer_winner_Some as Crosses>::FLAT);
    const ALIGN: usize = largest(1, <Answer_winner_Some as Crosses>::ALIGN);
    const SIZE: usize = aligned(aligned(1, Self::ALIGN) + largest(0, <Answer_winner_Some as Crosses>::SIZE), Self::ALIGN);
    unsafe fn from_flat(flat: &[u64]) -> Self { unsafe { match flat[0] as u8 { 0 => Self::None,
1 => Self::Some(<Answer_winner_Some as Crosses>::from_flat(&flat[1..])),
 _ => core::arch::wasm32::unreachable() } } }
    unsafe fn load(from: *const u8) -> Self { unsafe { match *from { 0 => Self::None,
1 => Self::Some(<Answer_winner_Some as Crosses>::load(from.add(Self::PAYLOAD))),
 _ => core::arch::wasm32::unreachable() } } }
    unsafe fn store(self, to: *mut u8) { unsafe { match self { Self::None => { *to = 0; }
Self::Some(held) => { *to = 1; held.store(to.add(Self::PAYLOAD)); }
 } } }
}
impl Answer_last_sky {
    const PAYLOAD: usize = aligned(1, <Self as Crosses>::ALIGN);
}
impl Crosses for Answer_last_sky {
    const FLAT: usize = 1 + 0;
    const ALIGN: usize = 1;
    const SIZE: usize = aligned(aligned(1, Self::ALIGN) + 0, Self::ALIGN);
    unsafe fn from_flat(flat: &[u64]) -> Self { unsafe { match flat[0] as u8 { 0 => Self::Tornado,
1 => Self::DarkMoon,
2 => Self::NoEffect,
3 => Self::BloodMoon,
4 => Self::HeavyStorm,
5 => Self::RiverDragon,
6 => Self::LightningStorm,
 _ => core::arch::wasm32::unreachable() } } }
    unsafe fn load(from: *const u8) -> Self { unsafe { match *from { 0 => Self::Tornado,
1 => Self::DarkMoon,
2 => Self::NoEffect,
3 => Self::BloodMoon,
4 => Self::HeavyStorm,
5 => Self::RiverDragon,
6 => Self::LightningStorm,
 _ => core::arch::wasm32::unreachable() } } }
    unsafe fn store(self, to: *mut u8) { unsafe { match self { Self::Tornado => { *to = 0; }
Self::DarkMoon => { *to = 1; }
Self::NoEffect => { *to = 2; }
Self::BloodMoon => { *to = 3; }
Self::HeavyStorm => { *to = 4; }
Self::RiverDragon => { *to = 5; }
Self::LightningStorm => { *to = 6; }
 } } }
}
impl Answer_next_team {
    const PAYLOAD: usize = aligned(1, <Self as Crosses>::ALIGN);
}
impl Crosses for Answer_next_team {
    const FLAT: usize = 1 + 0;
    const ALIGN: usize = 1;
    const SIZE: usize = aligned(aligned(1, Self::ALIGN) + 0, Self::ALIGN);
    unsafe fn from_flat(flat: &[u64]) -> Self { unsafe { match flat[0] as u8 { 0 => Self::TeamA,
1 => Self::TeamB,
 _ => core::arch::wasm32::unreachable() } } }
    unsafe fn load(from: *const u8) -> Self { unsafe { match *from { 0 => Self::TeamA,
1 => Self::TeamB,
 _ => core::arch::wasm32::unreachable() } } }
    unsafe fn store(self, to: *mut u8) { unsafe { match self { Self::TeamA => { *to = 0; }
Self::TeamB => { *to = 1; }
 } } }
}
impl Answer_shot_miss {
    const PAYLOAD: usize = aligned(1, <Self as Crosses>::ALIGN);
}
impl Crosses for Answer_shot_miss {
    const FLAT: usize = 1 + 0;
    const ALIGN: usize = 1;
    const SIZE: usize = aligned(aligned(1, Self::ALIGN) + 0, Self::ALIGN);
    unsafe fn from_flat(flat: &[u64]) -> Self { unsafe { match flat[0] as u8 { 0 => Self::NoMiss,
1 => Self::MissRiver,
2 => Self::MissGround,
3 => Self::MissOffmap,
4 => Self::MissSpikes,
5 => Self::MissTimeout,
6 => Self::MissBarricade,
7 => Self::MissDragonBlock,
 _ => core::arch::wasm32::unreachable() } } }
    unsafe fn load(from: *const u8) -> Self { unsafe { match *from { 0 => Self::NoMiss,
1 => Self::MissRiver,
2 => Self::MissGround,
3 => Self::MissOffmap,
4 => Self::MissSpikes,
5 => Self::MissTimeout,
6 => Self::MissBarricade,
7 => Self::MissDragonBlock,
 _ => core::arch::wasm32::unreachable() } } }
    unsafe fn store(self, to: *mut u8) { unsafe { match self { Self::NoMiss => { *to = 0; }
Self::MissRiver => { *to = 1; }
Self::MissGround => { *to = 2; }
Self::MissOffmap => { *to = 3; }
Self::MissSpikes => { *to = 4; }
Self::MissTimeout => { *to = 5; }
Self::MissBarricade => { *to = 6; }
Self::MissDragonBlock => { *to = 7; }
 } } }
}
impl Answer_shot_proc {
    const PAYLOAD: usize = aligned(1, <Self as Crosses>::ALIGN);
}
impl Crosses for Answer_shot_proc {
    const FLAT: usize = 1 + 0;
    const ALIGN: usize = 1;
    const SIZE: usize = aligned(aligned(1, Self::ALIGN) + 0, Self::ALIGN);
    unsafe fn from_flat(flat: &[u64]) -> Self { unsafe { match flat[0] as u8 { 0 => Self::NoProc,
1 => Self::BurnProc,
2 => Self::CritProc,
 _ => core::arch::wasm32::unreachable() } } }
    unsafe fn load(from: *const u8) -> Self { unsafe { match *from { 0 => Self::NoProc,
1 => Self::BurnProc,
2 => Self::CritProc,
 _ => core::arch::wasm32::unreachable() } } }
    unsafe fn store(self, to: *mut u8) { unsafe { match self { Self::NoProc => { *to = 0; }
Self::BurnProc => { *to = 1; }
Self::CritProc => { *to = 2; }
 } } }
}
impl Answer_last_global {
    const PAYLOAD: usize = aligned(1, <Self as Crosses>::ALIGN);
}
impl Crosses for Answer_last_global {
    const FLAT: usize = 1 + 0;
    const ALIGN: usize = 1;
    const SIZE: usize = aligned(aligned(1, Self::ALIGN) + 0, Self::ALIGN);
    unsafe fn from_flat(flat: &[u64]) -> Self { unsafe { match flat[0] as u8 { 0 => Self::Tornado,
1 => Self::DarkMoon,
2 => Self::NoEffect,
3 => Self::BloodMoon,
4 => Self::HeavyStorm,
5 => Self::RiverDragon,
6 => Self::LightningStorm,
 _ => core::arch::wasm32::unreachable() } } }
    unsafe fn load(from: *const u8) -> Self { unsafe { match *from { 0 => Self::Tornado,
1 => Self::DarkMoon,
2 => Self::NoEffect,
3 => Self::BloodMoon,
4 => Self::HeavyStorm,
5 => Self::RiverDragon,
6 => Self::LightningStorm,
 _ => core::arch::wasm32::unreachable() } } }
    unsafe fn store(self, to: *mut u8) { unsafe { match self { Self::Tornado => { *to = 0; }
Self::DarkMoon => { *to = 1; }
Self::NoEffect => { *to = 2; }
Self::BloodMoon => { *to = 3; }
Self::HeavyStorm => { *to = 4; }
Self::RiverDragon => { *to = 5; }
Self::LightningStorm => { *to = 6; }
 } } }
}
impl Answer_shot_weapon {
    const PAYLOAD: usize = aligned(1, <Self as Crosses>::ALIGN);
}
impl Crosses for Answer_shot_weapon {
    const FLAT: usize = 1 + 0;
    const ALIGN: usize = 1;
    const SIZE: usize = aligned(aligned(1, Self::ALIGN) + 0, Self::ALIGN);
    unsafe fn from_flat(flat: &[u64]) -> Self { unsafe { match flat[0] as u8 { 0 => Self::DragonStrike,
1 => Self::BallistaArrow,
2 => Self::ArcaneFireball,
3 => Self::CatapultBoulder,
 _ => core::arch::wasm32::unreachable() } } }
    unsafe fn load(from: *const u8) -> Self { unsafe { match *from { 0 => Self::DragonStrike,
1 => Self::BallistaArrow,
2 => Self::ArcaneFireball,
3 => Self::CatapultBoulder,
 _ => core::arch::wasm32::unreachable() } } }
    unsafe fn store(self, to: *mut u8) { unsafe { match self { Self::DragonStrike => { *to = 0; }
Self::BallistaArrow => { *to = 1; }
Self::ArcaneFireball => { *to = 2; }
Self::CatapultBoulder => { *to = 3; }
 } } }
}
impl Answer_next_shooter {
    const PAYLOAD: usize = aligned(1, <Self as Crosses>::ALIGN);
}
impl Crosses for Answer_next_shooter {
    const FLAT: usize = 1 + largest(0, <String as Crosses>::FLAT);
    const ALIGN: usize = largest(1, <String as Crosses>::ALIGN);
    const SIZE: usize = aligned(aligned(1, Self::ALIGN) + largest(0, <String as Crosses>::SIZE), Self::ALIGN);
    unsafe fn from_flat(flat: &[u64]) -> Self { unsafe { match flat[0] as u8 { 0 => Self::Bot,
1 => Self::Human(<String as Crosses>::from_flat(&flat[1..])),
2 => Self::NoShooter,
 _ => core::arch::wasm32::unreachable() } } }
    unsafe fn load(from: *const u8) -> Self { unsafe { match *from { 0 => Self::Bot,
1 => Self::Human(<String as Crosses>::load(from.add(Self::PAYLOAD))),
2 => Self::NoShooter,
 _ => core::arch::wasm32::unreachable() } } }
    unsafe fn store(self, to: *mut u8) { unsafe { match self { Self::Bot => { *to = 0; }
Self::Human(held) => { *to = 1; held.store(to.add(Self::PAYLOAD)); }
Self::NoShooter => { *to = 2; }
 } } }
}
impl Answer_shot_hit_part {
    const PAYLOAD: usize = aligned(1, <Self as Crosses>::ALIGN);
}
impl Crosses for Answer_shot_hit_part {
    const FLAT: usize = 1 + 0;
    const ALIGN: usize = 1;
    const SIZE: usize = aligned(aligned(1, Self::ALIGN) + 0, Self::ALIGN);
    unsafe fn from_flat(flat: &[u64]) -> Self { unsafe { match flat[0] as u8 { 0 => Self::Core,
1 => Self::Roof,
2 => Self::Tower,
3 => Self::NoPart,
 _ => core::arch::wasm32::unreachable() } } }
    unsafe fn load(from: *const u8) -> Self { unsafe { match *from { 0 => Self::Core,
1 => Self::Roof,
2 => Self::Tower,
3 => Self::NoPart,
 _ => core::arch::wasm32::unreachable() } } }
    unsafe fn store(self, to: *mut u8) { unsafe { match self { Self::Core => { *to = 0; }
Self::Roof => { *to = 1; }
Self::Tower => { *to = 2; }
Self::NoPart => { *to = 3; }
 } } }
}
impl Answer_shot_hit_team_Some {
    const PAYLOAD: usize = aligned(1, <Self as Crosses>::ALIGN);
}
impl Crosses for Answer_shot_hit_team_Some {
    const FLAT: usize = 1 + 0;
    const ALIGN: usize = 1;
    const SIZE: usize = aligned(aligned(1, Self::ALIGN) + 0, Self::ALIGN);
    unsafe fn from_flat(flat: &[u64]) -> Self { unsafe { match flat[0] as u8 { 0 => Self::TeamA,
1 => Self::TeamB,
 _ => core::arch::wasm32::unreachable() } } }
    unsafe fn load(from: *const u8) -> Self { unsafe { match *from { 0 => Self::TeamA,
1 => Self::TeamB,
 _ => core::arch::wasm32::unreachable() } } }
    unsafe fn store(self, to: *mut u8) { unsafe { match self { Self::TeamA => { *to = 0; }
Self::TeamB => { *to = 1; }
 } } }
}
impl Answer_shot_hit_team {
    const PAYLOAD: usize = aligned(1, <Self as Crosses>::ALIGN);
}
impl Crosses for Answer_shot_hit_team {
    const FLAT: usize = 1 + largest(0, <Answer_shot_hit_team_Some as Crosses>::FLAT);
    const ALIGN: usize = largest(1, <Answer_shot_hit_team_Some as Crosses>::ALIGN);
    const SIZE: usize = aligned(aligned(1, Self::ALIGN) + largest(0, <Answer_shot_hit_team_Some as Crosses>::SIZE), Self::ALIGN);
    unsafe fn from_flat(flat: &[u64]) -> Self { unsafe { match flat[0] as u8 { 0 => Self::None,
1 => Self::Some(<Answer_shot_hit_team_Some as Crosses>::from_flat(&flat[1..])),
 _ => core::arch::wasm32::unreachable() } } }
    unsafe fn load(from: *const u8) -> Self { unsafe { match *from { 0 => Self::None,
1 => Self::Some(<Answer_shot_hit_team_Some as Crosses>::load(from.add(Self::PAYLOAD))),
 _ => core::arch::wasm32::unreachable() } } }
    unsafe fn store(self, to: *mut u8) { unsafe { match self { Self::None => { *to = 0; }
Self::Some(held) => { *to = 1; held.store(to.add(Self::PAYLOAD)); }
 } } }
}
impl Answer_shot_barricade_team_Some {
    const PAYLOAD: usize = aligned(1, <Self as Crosses>::ALIGN);
}
impl Crosses for Answer_shot_barricade_team_Some {
    const FLAT: usize = 1 + 0;
    const ALIGN: usize = 1;
    const SIZE: usize = aligned(aligned(1, Self::ALIGN) + 0, Self::ALIGN);
    unsafe fn from_flat(flat: &[u64]) -> Self { unsafe { match flat[0] as u8 { 0 => Self::TeamA,
1 => Self::TeamB,
 _ => core::arch::wasm32::unreachable() } } }
    unsafe fn load(from: *const u8) -> Self { unsafe { match *from { 0 => Self::TeamA,
1 => Self::TeamB,
 _ => core::arch::wasm32::unreachable() } } }
    unsafe fn store(self, to: *mut u8) { unsafe { match self { Self::TeamA => { *to = 0; }
Self::TeamB => { *to = 1; }
 } } }
}
impl Answer_shot_barricade_team {
    const PAYLOAD: usize = aligned(1, <Self as Crosses>::ALIGN);
}
impl Crosses for Answer_shot_barricade_team {
    const FLAT: usize = 1 + largest(0, <Answer_shot_barricade_team_Some as Crosses>::FLAT);
    const ALIGN: usize = largest(1, <Answer_shot_barricade_team_Some as Crosses>::ALIGN);
    const SIZE: usize = aligned(aligned(1, Self::ALIGN) + largest(0, <Answer_shot_barricade_team_Some as Crosses>::SIZE), Self::ALIGN);
    unsafe fn from_flat(flat: &[u64]) -> Self { unsafe { match flat[0] as u8 { 0 => Self::None,
1 => Self::Some(<Answer_shot_barricade_team_Some as Crosses>::from_flat(&flat[1..])),
 _ => core::arch::wasm32::unreachable() } } }
    unsafe fn load(from: *const u8) -> Self { unsafe { match *from { 0 => Self::None,
1 => Self::Some(<Answer_shot_barricade_team_Some as Crosses>::load(from.add(Self::PAYLOAD))),
 _ => core::arch::wasm32::unreachable() } } }
    unsafe fn store(self, to: *mut u8) { unsafe { match self { Self::None => { *to = 0; }
Self::Some(held) => { *to = 1; held.store(to.add(Self::PAYLOAD)); }
 } } }
}
impl Answer_shot_last_stand_team_Some {
    const PAYLOAD: usize = aligned(1, <Self as Crosses>::ALIGN);
}
impl Crosses for Answer_shot_last_stand_team_Some {
    const FLAT: usize = 1 + 0;
    const ALIGN: usize = 1;
    const SIZE: usize = aligned(aligned(1, Self::ALIGN) + 0, Self::ALIGN);
    unsafe fn from_flat(flat: &[u64]) -> Self { unsafe { match flat[0] as u8 { 0 => Self::TeamA,
1 => Self::TeamB,
 _ => core::arch::wasm32::unreachable() } } }
    unsafe fn load(from: *const u8) -> Self { unsafe { match *from { 0 => Self::TeamA,
1 => Self::TeamB,
 _ => core::arch::wasm32::unreachable() } } }
    unsafe fn store(self, to: *mut u8) { unsafe { match self { Self::TeamA => { *to = 0; }
Self::TeamB => { *to = 1; }
 } } }
}
impl Answer_shot_last_stand_team {
    const PAYLOAD: usize = aligned(1, <Self as Crosses>::ALIGN);
}
impl Crosses for Answer_shot_last_stand_team {
    const FLAT: usize = 1 + largest(0, <Answer_shot_last_stand_team_Some as Crosses>::FLAT);
    const ALIGN: usize = largest(1, <Answer_shot_last_stand_team_Some as Crosses>::ALIGN);
    const SIZE: usize = aligned(aligned(1, Self::ALIGN) + largest(0, <Answer_shot_last_stand_team_Some as Crosses>::SIZE), Self::ALIGN);
    unsafe fn from_flat(flat: &[u64]) -> Self { unsafe { match flat[0] as u8 { 0 => Self::None,
1 => Self::Some(<Answer_shot_last_stand_team_Some as Crosses>::from_flat(&flat[1..])),
 _ => core::arch::wasm32::unreachable() } } }
    unsafe fn load(from: *const u8) -> Self { unsafe { match *from { 0 => Self::None,
1 => Self::Some(<Answer_shot_last_stand_team_Some as Crosses>::load(from.add(Self::PAYLOAD))),
 _ => core::arch::wasm32::unreachable() } } }
    unsafe fn store(self, to: *mut u8) { unsafe { match self { Self::None => { *to = 0; }
Self::Some(held) => { *to = 1; held.store(to.add(Self::PAYLOAD)); }
 } } }
}
impl Crosses for Answer {
    const FLAT: usize = <i64 as Crosses>::FLAT + <i64 as Crosses>::FLAT + <Answer_kind as Crosses>::FLAT + <u64 as Crosses>::FLAT + <i64 as Crosses>::FLAT + <Answer_effect as Crosses>::FLAT + <i64 as Crosses>::FLAT + <i64 as Crosses>::FLAT + <i64 as Crosses>::FLAT + <i64 as Crosses>::FLAT + <i64 as Crosses>::FLAT + <Answer_winner as Crosses>::FLAT + <i64 as Crosses>::FLAT + <i64 as Crosses>::FLAT + <i64 as Crosses>::FLAT + <Answer_last_sky as Crosses>::FLAT + <i64 as Crosses>::FLAT + <String as Crosses>::FLAT + <Answer_next_team as Crosses>::FLAT + <i64 as Crosses>::FLAT + <Answer_shot_miss as Crosses>::FLAT + <Answer_shot_proc as Crosses>::FLAT + <i64 as Crosses>::FLAT + <bool as Crosses>::FLAT + <i64 as Crosses>::FLAT + <i64 as Crosses>::FLAT + <i64 as Crosses>::FLAT + <i64 as Crosses>::FLAT + <bool as Crosses>::FLAT + <bool as Crosses>::FLAT + <i64 as Crosses>::FLAT + <Answer_last_global as Crosses>::FLAT + <i64 as Crosses>::FLAT + <i64 as Crosses>::FLAT + <i64 as Crosses>::FLAT + <i64 as Crosses>::FLAT + <i64 as Crosses>::FLAT + <Answer_shot_weapon as Crosses>::FLAT + <i64 as Crosses>::FLAT + <i64 as Crosses>::FLAT + <Answer_next_shooter as Crosses>::FLAT + <bool as Crosses>::FLAT + <i64 as Crosses>::FLAT + <Answer_shot_hit_part as Crosses>::FLAT + <Answer_shot_hit_team as Crosses>::FLAT + <i64 as Crosses>::FLAT + <i64 as Crosses>::FLAT + <i64 as Crosses>::FLAT + <Answer_shot_barricade_team as Crosses>::FLAT + <Answer_shot_last_stand_team as Crosses>::FLAT;
    const ALIGN: usize = largest(largest(largest(largest(largest(largest(largest(largest(largest(largest(largest(largest(largest(largest(largest(largest(largest(largest(largest(largest(largest(largest(largest(largest(largest(largest(largest(largest(largest(largest(largest(largest(largest(largest(largest(largest(largest(largest(largest(largest(largest(largest(largest(largest(largest(largest(largest(largest(largest(largest(1, <i64 as Crosses>::ALIGN), <i64 as Crosses>::ALIGN), <Answer_kind as Crosses>::ALIGN), <u64 as Crosses>::ALIGN), <i64 as Crosses>::ALIGN), <Answer_effect as Crosses>::ALIGN), <i64 as Crosses>::ALIGN), <i64 as Crosses>::ALIGN), <i64 as Crosses>::ALIGN), <i64 as Crosses>::ALIGN), <i64 as Crosses>::ALIGN), <Answer_winner as Crosses>::ALIGN), <i64 as Crosses>::ALIGN), <i64 as Crosses>::ALIGN), <i64 as Crosses>::ALIGN), <Answer_last_sky as Crosses>::ALIGN), <i64 as Crosses>::ALIGN), <String as Crosses>::ALIGN), <Answer_next_team as Crosses>::ALIGN), <i64 as Crosses>::ALIGN), <Answer_shot_miss as Crosses>::ALIGN), <Answer_shot_proc as Crosses>::ALIGN), <i64 as Crosses>::ALIGN), <bool as Crosses>::ALIGN), <i64 as Crosses>::ALIGN), <i64 as Crosses>::ALIGN), <i64 as Crosses>::ALIGN), <i64 as Crosses>::ALIGN), <bool as Crosses>::ALIGN), <bool as Crosses>::ALIGN), <i64 as Crosses>::ALIGN), <Answer_last_global as Crosses>::ALIGN), <i64 as Crosses>::ALIGN), <i64 as Crosses>::ALIGN), <i64 as Crosses>::ALIGN), <i64 as Crosses>::ALIGN), <i64 as Crosses>::ALIGN), <Answer_shot_weapon as Crosses>::ALIGN), <i64 as Crosses>::ALIGN), <i64 as Crosses>::ALIGN), <Answer_next_shooter as Crosses>::ALIGN), <bool as Crosses>::ALIGN), <i64 as Crosses>::ALIGN), <Answer_shot_hit_part as Crosses>::ALIGN), <Answer_shot_hit_team as Crosses>::ALIGN), <i64 as Crosses>::ALIGN), <i64 as Crosses>::ALIGN), <i64 as Crosses>::ALIGN), <Answer_shot_barricade_team as Crosses>::ALIGN), <Answer_shot_last_stand_team as Crosses>::ALIGN);
    const SIZE: usize = aligned(aligned(aligned(aligned(aligned(aligned(aligned(aligned(aligned(aligned(aligned(aligned(aligned(aligned(aligned(aligned(aligned(aligned(aligned(aligned(aligned(aligned(aligned(aligned(aligned(aligned(aligned(aligned(aligned(aligned(aligned(aligned(aligned(aligned(aligned(aligned(aligned(aligned(aligned(aligned(aligned(aligned(aligned(aligned(aligned(aligned(aligned(aligned(aligned(aligned(aligned(0, <i64 as Crosses>::ALIGN) + <i64 as Crosses>::SIZE, <i64 as Crosses>::ALIGN) + <i64 as Crosses>::SIZE, <Answer_kind as Crosses>::ALIGN) + <Answer_kind as Crosses>::SIZE, <u64 as Crosses>::ALIGN) + <u64 as Crosses>::SIZE, <i64 as Crosses>::ALIGN) + <i64 as Crosses>::SIZE, <Answer_effect as Crosses>::ALIGN) + <Answer_effect as Crosses>::SIZE, <i64 as Crosses>::ALIGN) + <i64 as Crosses>::SIZE, <i64 as Crosses>::ALIGN) + <i64 as Crosses>::SIZE, <i64 as Crosses>::ALIGN) + <i64 as Crosses>::SIZE, <i64 as Crosses>::ALIGN) + <i64 as Crosses>::SIZE, <i64 as Crosses>::ALIGN) + <i64 as Crosses>::SIZE, <Answer_winner as Crosses>::ALIGN) + <Answer_winner as Crosses>::SIZE, <i64 as Crosses>::ALIGN) + <i64 as Crosses>::SIZE, <i64 as Crosses>::ALIGN) + <i64 as Crosses>::SIZE, <i64 as Crosses>::ALIGN) + <i64 as Crosses>::SIZE, <Answer_last_sky as Crosses>::ALIGN) + <Answer_last_sky as Crosses>::SIZE, <i64 as Crosses>::ALIGN) + <i64 as Crosses>::SIZE, <String as Crosses>::ALIGN) + <String as Crosses>::SIZE, <Answer_next_team as Crosses>::ALIGN) + <Answer_next_team as Crosses>::SIZE, <i64 as Crosses>::ALIGN) + <i64 as Crosses>::SIZE, <Answer_shot_miss as Crosses>::ALIGN) + <Answer_shot_miss as Crosses>::SIZE, <Answer_shot_proc as Crosses>::ALIGN) + <Answer_shot_proc as Crosses>::SIZE, <i64 as Crosses>::ALIGN) + <i64 as Crosses>::SIZE, <bool as Crosses>::ALIGN) + <bool as Crosses>::SIZE, <i64 as Crosses>::ALIGN) + <i64 as Crosses>::SIZE, <i64 as Crosses>::ALIGN) + <i64 as Crosses>::SIZE, <i64 as Crosses>::ALIGN) + <i64 as Crosses>::SIZE, <i64 as Crosses>::ALIGN) + <i64 as Crosses>::SIZE, <bool as Crosses>::ALIGN) + <bool as Crosses>::SIZE, <bool as Crosses>::ALIGN) + <bool as Crosses>::SIZE, <i64 as Crosses>::ALIGN) + <i64 as Crosses>::SIZE, <Answer_last_global as Crosses>::ALIGN) + <Answer_last_global as Crosses>::SIZE, <i64 as Crosses>::ALIGN) + <i64 as Crosses>::SIZE, <i64 as Crosses>::ALIGN) + <i64 as Crosses>::SIZE, <i64 as Crosses>::ALIGN) + <i64 as Crosses>::SIZE, <i64 as Crosses>::ALIGN) + <i64 as Crosses>::SIZE, <i64 as Crosses>::ALIGN) + <i64 as Crosses>::SIZE, <Answer_shot_weapon as Crosses>::ALIGN) + <Answer_shot_weapon as Crosses>::SIZE, <i64 as Crosses>::ALIGN) + <i64 as Crosses>::SIZE, <i64 as Crosses>::ALIGN) + <i64 as Crosses>::SIZE, <Answer_next_shooter as Crosses>::ALIGN) + <Answer_next_shooter as Crosses>::SIZE, <bool as Crosses>::ALIGN) + <bool as Crosses>::SIZE, <i64 as Crosses>::ALIGN) + <i64 as Crosses>::SIZE, <Answer_shot_hit_part as Crosses>::ALIGN) + <Answer_shot_hit_part as Crosses>::SIZE, <Answer_shot_hit_team as Crosses>::ALIGN) + <Answer_shot_hit_team as Crosses>::SIZE, <i64 as Crosses>::ALIGN) + <i64 as Crosses>::SIZE, <i64 as Crosses>::ALIGN) + <i64 as Crosses>::SIZE, <i64 as Crosses>::ALIGN) + <i64 as Crosses>::SIZE, <Answer_shot_barricade_team as Crosses>::ALIGN) + <Answer_shot_barricade_team as Crosses>::SIZE, <Answer_shot_last_stand_team as Crosses>::ALIGN) + <Answer_shot_last_stand_team as Crosses>::SIZE, Self::ALIGN);
    unsafe fn from_flat(flat: &[u64]) -> Self { unsafe { let mut at = 0;
let f0 = <i64 as Crosses>::from_flat(&flat[at..]); at += <i64 as Crosses>::FLAT;
let f1 = <i64 as Crosses>::from_flat(&flat[at..]); at += <i64 as Crosses>::FLAT;
let f2 = <Answer_kind as Crosses>::from_flat(&flat[at..]); at += <Answer_kind as Crosses>::FLAT;
let f3 = <u64 as Crosses>::from_flat(&flat[at..]); at += <u64 as Crosses>::FLAT;
let f4 = <i64 as Crosses>::from_flat(&flat[at..]); at += <i64 as Crosses>::FLAT;
let f5 = <Answer_effect as Crosses>::from_flat(&flat[at..]); at += <Answer_effect as Crosses>::FLAT;
let f6 = <i64 as Crosses>::from_flat(&flat[at..]); at += <i64 as Crosses>::FLAT;
let f7 = <i64 as Crosses>::from_flat(&flat[at..]); at += <i64 as Crosses>::FLAT;
let f8 = <i64 as Crosses>::from_flat(&flat[at..]); at += <i64 as Crosses>::FLAT;
let f9 = <i64 as Crosses>::from_flat(&flat[at..]); at += <i64 as Crosses>::FLAT;
let f10 = <i64 as Crosses>::from_flat(&flat[at..]); at += <i64 as Crosses>::FLAT;
let f11 = <Answer_winner as Crosses>::from_flat(&flat[at..]); at += <Answer_winner as Crosses>::FLAT;
let f12 = <i64 as Crosses>::from_flat(&flat[at..]); at += <i64 as Crosses>::FLAT;
let f13 = <i64 as Crosses>::from_flat(&flat[at..]); at += <i64 as Crosses>::FLAT;
let f14 = <i64 as Crosses>::from_flat(&flat[at..]); at += <i64 as Crosses>::FLAT;
let f15 = <Answer_last_sky as Crosses>::from_flat(&flat[at..]); at += <Answer_last_sky as Crosses>::FLAT;
let f16 = <i64 as Crosses>::from_flat(&flat[at..]); at += <i64 as Crosses>::FLAT;
let f17 = <String as Crosses>::from_flat(&flat[at..]); at += <String as Crosses>::FLAT;
let f18 = <Answer_next_team as Crosses>::from_flat(&flat[at..]); at += <Answer_next_team as Crosses>::FLAT;
let f19 = <i64 as Crosses>::from_flat(&flat[at..]); at += <i64 as Crosses>::FLAT;
let f20 = <Answer_shot_miss as Crosses>::from_flat(&flat[at..]); at += <Answer_shot_miss as Crosses>::FLAT;
let f21 = <Answer_shot_proc as Crosses>::from_flat(&flat[at..]); at += <Answer_shot_proc as Crosses>::FLAT;
let f22 = <i64 as Crosses>::from_flat(&flat[at..]); at += <i64 as Crosses>::FLAT;
let f23 = <bool as Crosses>::from_flat(&flat[at..]); at += <bool as Crosses>::FLAT;
let f24 = <i64 as Crosses>::from_flat(&flat[at..]); at += <i64 as Crosses>::FLAT;
let f25 = <i64 as Crosses>::from_flat(&flat[at..]); at += <i64 as Crosses>::FLAT;
let f26 = <i64 as Crosses>::from_flat(&flat[at..]); at += <i64 as Crosses>::FLAT;
let f27 = <i64 as Crosses>::from_flat(&flat[at..]); at += <i64 as Crosses>::FLAT;
let f28 = <bool as Crosses>::from_flat(&flat[at..]); at += <bool as Crosses>::FLAT;
let f29 = <bool as Crosses>::from_flat(&flat[at..]); at += <bool as Crosses>::FLAT;
let f30 = <i64 as Crosses>::from_flat(&flat[at..]); at += <i64 as Crosses>::FLAT;
let f31 = <Answer_last_global as Crosses>::from_flat(&flat[at..]); at += <Answer_last_global as Crosses>::FLAT;
let f32 = <i64 as Crosses>::from_flat(&flat[at..]); at += <i64 as Crosses>::FLAT;
let f33 = <i64 as Crosses>::from_flat(&flat[at..]); at += <i64 as Crosses>::FLAT;
let f34 = <i64 as Crosses>::from_flat(&flat[at..]); at += <i64 as Crosses>::FLAT;
let f35 = <i64 as Crosses>::from_flat(&flat[at..]); at += <i64 as Crosses>::FLAT;
let f36 = <i64 as Crosses>::from_flat(&flat[at..]); at += <i64 as Crosses>::FLAT;
let f37 = <Answer_shot_weapon as Crosses>::from_flat(&flat[at..]); at += <Answer_shot_weapon as Crosses>::FLAT;
let f38 = <i64 as Crosses>::from_flat(&flat[at..]); at += <i64 as Crosses>::FLAT;
let f39 = <i64 as Crosses>::from_flat(&flat[at..]); at += <i64 as Crosses>::FLAT;
let f40 = <Answer_next_shooter as Crosses>::from_flat(&flat[at..]); at += <Answer_next_shooter as Crosses>::FLAT;
let f41 = <bool as Crosses>::from_flat(&flat[at..]); at += <bool as Crosses>::FLAT;
let f42 = <i64 as Crosses>::from_flat(&flat[at..]); at += <i64 as Crosses>::FLAT;
let f43 = <Answer_shot_hit_part as Crosses>::from_flat(&flat[at..]); at += <Answer_shot_hit_part as Crosses>::FLAT;
let f44 = <Answer_shot_hit_team as Crosses>::from_flat(&flat[at..]); at += <Answer_shot_hit_team as Crosses>::FLAT;
let f45 = <i64 as Crosses>::from_flat(&flat[at..]); at += <i64 as Crosses>::FLAT;
let f46 = <i64 as Crosses>::from_flat(&flat[at..]); at += <i64 as Crosses>::FLAT;
let f47 = <i64 as Crosses>::from_flat(&flat[at..]); at += <i64 as Crosses>::FLAT;
let f48 = <Answer_shot_barricade_team as Crosses>::from_flat(&flat[at..]); at += <Answer_shot_barricade_team as Crosses>::FLAT;
let f49 = <Answer_shot_last_stand_team as Crosses>::from_flat(&flat[at..]); at += <Answer_shot_last_stand_team as Crosses>::FLAT;
 let _ = at; Self { hp_a: f0, hp_b: f1, kind: f2, lead: f3, exits: f4, effect: f5, skip_a: f6, skip_b: f7, sky_cd: f8, wind_x: f9, wind_y: f10, winner: f11, arrivals: f12, cursor_a: f13, cursor_b: f14, last_sky: f15, map_seed: f16, match_id: f17, next_team: f18, rng_state: f19, shot_miss: f20, shot_proc: f21, stat_hits: f22, dragon_hit: f23, shot_angle: f24, shot_power: f25, stat_crits: f26, tornado_cd: f27, barricade_a: f28, barricade_b: f29, effect_seed: f30, last_global: f31, mist_a_left: f32, mist_a_used: f33, mist_b_left: f34, mist_b_used: f35, shot_damage: f36, shot_weapon: f37, stat_damage: f38, effect_turns: f39, next_shooter: f40, shot_critical: f41, shot_duration: f42, shot_hit_part: f43, shot_hit_team: f44, shot_impact_x: f45, shot_impact_y: f46, shot_dragon_clock: f47, shot_barricade_team: f48, shot_last_stand_team: f49 } } }
    unsafe fn load(from: *const u8) -> Self { unsafe { let mut offset = 0;
offset = aligned(offset, <i64 as Crosses>::ALIGN); let f0 = <i64 as Crosses>::load(from.add(offset)); offset += <i64 as Crosses>::SIZE;
offset = aligned(offset, <i64 as Crosses>::ALIGN); let f1 = <i64 as Crosses>::load(from.add(offset)); offset += <i64 as Crosses>::SIZE;
offset = aligned(offset, <Answer_kind as Crosses>::ALIGN); let f2 = <Answer_kind as Crosses>::load(from.add(offset)); offset += <Answer_kind as Crosses>::SIZE;
offset = aligned(offset, <u64 as Crosses>::ALIGN); let f3 = <u64 as Crosses>::load(from.add(offset)); offset += <u64 as Crosses>::SIZE;
offset = aligned(offset, <i64 as Crosses>::ALIGN); let f4 = <i64 as Crosses>::load(from.add(offset)); offset += <i64 as Crosses>::SIZE;
offset = aligned(offset, <Answer_effect as Crosses>::ALIGN); let f5 = <Answer_effect as Crosses>::load(from.add(offset)); offset += <Answer_effect as Crosses>::SIZE;
offset = aligned(offset, <i64 as Crosses>::ALIGN); let f6 = <i64 as Crosses>::load(from.add(offset)); offset += <i64 as Crosses>::SIZE;
offset = aligned(offset, <i64 as Crosses>::ALIGN); let f7 = <i64 as Crosses>::load(from.add(offset)); offset += <i64 as Crosses>::SIZE;
offset = aligned(offset, <i64 as Crosses>::ALIGN); let f8 = <i64 as Crosses>::load(from.add(offset)); offset += <i64 as Crosses>::SIZE;
offset = aligned(offset, <i64 as Crosses>::ALIGN); let f9 = <i64 as Crosses>::load(from.add(offset)); offset += <i64 as Crosses>::SIZE;
offset = aligned(offset, <i64 as Crosses>::ALIGN); let f10 = <i64 as Crosses>::load(from.add(offset)); offset += <i64 as Crosses>::SIZE;
offset = aligned(offset, <Answer_winner as Crosses>::ALIGN); let f11 = <Answer_winner as Crosses>::load(from.add(offset)); offset += <Answer_winner as Crosses>::SIZE;
offset = aligned(offset, <i64 as Crosses>::ALIGN); let f12 = <i64 as Crosses>::load(from.add(offset)); offset += <i64 as Crosses>::SIZE;
offset = aligned(offset, <i64 as Crosses>::ALIGN); let f13 = <i64 as Crosses>::load(from.add(offset)); offset += <i64 as Crosses>::SIZE;
offset = aligned(offset, <i64 as Crosses>::ALIGN); let f14 = <i64 as Crosses>::load(from.add(offset)); offset += <i64 as Crosses>::SIZE;
offset = aligned(offset, <Answer_last_sky as Crosses>::ALIGN); let f15 = <Answer_last_sky as Crosses>::load(from.add(offset)); offset += <Answer_last_sky as Crosses>::SIZE;
offset = aligned(offset, <i64 as Crosses>::ALIGN); let f16 = <i64 as Crosses>::load(from.add(offset)); offset += <i64 as Crosses>::SIZE;
offset = aligned(offset, <String as Crosses>::ALIGN); let f17 = <String as Crosses>::load(from.add(offset)); offset += <String as Crosses>::SIZE;
offset = aligned(offset, <Answer_next_team as Crosses>::ALIGN); let f18 = <Answer_next_team as Crosses>::load(from.add(offset)); offset += <Answer_next_team as Crosses>::SIZE;
offset = aligned(offset, <i64 as Crosses>::ALIGN); let f19 = <i64 as Crosses>::load(from.add(offset)); offset += <i64 as Crosses>::SIZE;
offset = aligned(offset, <Answer_shot_miss as Crosses>::ALIGN); let f20 = <Answer_shot_miss as Crosses>::load(from.add(offset)); offset += <Answer_shot_miss as Crosses>::SIZE;
offset = aligned(offset, <Answer_shot_proc as Crosses>::ALIGN); let f21 = <Answer_shot_proc as Crosses>::load(from.add(offset)); offset += <Answer_shot_proc as Crosses>::SIZE;
offset = aligned(offset, <i64 as Crosses>::ALIGN); let f22 = <i64 as Crosses>::load(from.add(offset)); offset += <i64 as Crosses>::SIZE;
offset = aligned(offset, <bool as Crosses>::ALIGN); let f23 = <bool as Crosses>::load(from.add(offset)); offset += <bool as Crosses>::SIZE;
offset = aligned(offset, <i64 as Crosses>::ALIGN); let f24 = <i64 as Crosses>::load(from.add(offset)); offset += <i64 as Crosses>::SIZE;
offset = aligned(offset, <i64 as Crosses>::ALIGN); let f25 = <i64 as Crosses>::load(from.add(offset)); offset += <i64 as Crosses>::SIZE;
offset = aligned(offset, <i64 as Crosses>::ALIGN); let f26 = <i64 as Crosses>::load(from.add(offset)); offset += <i64 as Crosses>::SIZE;
offset = aligned(offset, <i64 as Crosses>::ALIGN); let f27 = <i64 as Crosses>::load(from.add(offset)); offset += <i64 as Crosses>::SIZE;
offset = aligned(offset, <bool as Crosses>::ALIGN); let f28 = <bool as Crosses>::load(from.add(offset)); offset += <bool as Crosses>::SIZE;
offset = aligned(offset, <bool as Crosses>::ALIGN); let f29 = <bool as Crosses>::load(from.add(offset)); offset += <bool as Crosses>::SIZE;
offset = aligned(offset, <i64 as Crosses>::ALIGN); let f30 = <i64 as Crosses>::load(from.add(offset)); offset += <i64 as Crosses>::SIZE;
offset = aligned(offset, <Answer_last_global as Crosses>::ALIGN); let f31 = <Answer_last_global as Crosses>::load(from.add(offset)); offset += <Answer_last_global as Crosses>::SIZE;
offset = aligned(offset, <i64 as Crosses>::ALIGN); let f32 = <i64 as Crosses>::load(from.add(offset)); offset += <i64 as Crosses>::SIZE;
offset = aligned(offset, <i64 as Crosses>::ALIGN); let f33 = <i64 as Crosses>::load(from.add(offset)); offset += <i64 as Crosses>::SIZE;
offset = aligned(offset, <i64 as Crosses>::ALIGN); let f34 = <i64 as Crosses>::load(from.add(offset)); offset += <i64 as Crosses>::SIZE;
offset = aligned(offset, <i64 as Crosses>::ALIGN); let f35 = <i64 as Crosses>::load(from.add(offset)); offset += <i64 as Crosses>::SIZE;
offset = aligned(offset, <i64 as Crosses>::ALIGN); let f36 = <i64 as Crosses>::load(from.add(offset)); offset += <i64 as Crosses>::SIZE;
offset = aligned(offset, <Answer_shot_weapon as Crosses>::ALIGN); let f37 = <Answer_shot_weapon as Crosses>::load(from.add(offset)); offset += <Answer_shot_weapon as Crosses>::SIZE;
offset = aligned(offset, <i64 as Crosses>::ALIGN); let f38 = <i64 as Crosses>::load(from.add(offset)); offset += <i64 as Crosses>::SIZE;
offset = aligned(offset, <i64 as Crosses>::ALIGN); let f39 = <i64 as Crosses>::load(from.add(offset)); offset += <i64 as Crosses>::SIZE;
offset = aligned(offset, <Answer_next_shooter as Crosses>::ALIGN); let f40 = <Answer_next_shooter as Crosses>::load(from.add(offset)); offset += <Answer_next_shooter as Crosses>::SIZE;
offset = aligned(offset, <bool as Crosses>::ALIGN); let f41 = <bool as Crosses>::load(from.add(offset)); offset += <bool as Crosses>::SIZE;
offset = aligned(offset, <i64 as Crosses>::ALIGN); let f42 = <i64 as Crosses>::load(from.add(offset)); offset += <i64 as Crosses>::SIZE;
offset = aligned(offset, <Answer_shot_hit_part as Crosses>::ALIGN); let f43 = <Answer_shot_hit_part as Crosses>::load(from.add(offset)); offset += <Answer_shot_hit_part as Crosses>::SIZE;
offset = aligned(offset, <Answer_shot_hit_team as Crosses>::ALIGN); let f44 = <Answer_shot_hit_team as Crosses>::load(from.add(offset)); offset += <Answer_shot_hit_team as Crosses>::SIZE;
offset = aligned(offset, <i64 as Crosses>::ALIGN); let f45 = <i64 as Crosses>::load(from.add(offset)); offset += <i64 as Crosses>::SIZE;
offset = aligned(offset, <i64 as Crosses>::ALIGN); let f46 = <i64 as Crosses>::load(from.add(offset)); offset += <i64 as Crosses>::SIZE;
offset = aligned(offset, <i64 as Crosses>::ALIGN); let f47 = <i64 as Crosses>::load(from.add(offset)); offset += <i64 as Crosses>::SIZE;
offset = aligned(offset, <Answer_shot_barricade_team as Crosses>::ALIGN); let f48 = <Answer_shot_barricade_team as Crosses>::load(from.add(offset)); offset += <Answer_shot_barricade_team as Crosses>::SIZE;
offset = aligned(offset, <Answer_shot_last_stand_team as Crosses>::ALIGN); let f49 = <Answer_shot_last_stand_team as Crosses>::load(from.add(offset)); offset += <Answer_shot_last_stand_team as Crosses>::SIZE;
 let _ = offset; let _ = from; Self { hp_a: f0, hp_b: f1, kind: f2, lead: f3, exits: f4, effect: f5, skip_a: f6, skip_b: f7, sky_cd: f8, wind_x: f9, wind_y: f10, winner: f11, arrivals: f12, cursor_a: f13, cursor_b: f14, last_sky: f15, map_seed: f16, match_id: f17, next_team: f18, rng_state: f19, shot_miss: f20, shot_proc: f21, stat_hits: f22, dragon_hit: f23, shot_angle: f24, shot_power: f25, stat_crits: f26, tornado_cd: f27, barricade_a: f28, barricade_b: f29, effect_seed: f30, last_global: f31, mist_a_left: f32, mist_a_used: f33, mist_b_left: f34, mist_b_used: f35, shot_damage: f36, shot_weapon: f37, stat_damage: f38, effect_turns: f39, next_shooter: f40, shot_critical: f41, shot_duration: f42, shot_hit_part: f43, shot_hit_team: f44, shot_impact_x: f45, shot_impact_y: f46, shot_dragon_clock: f47, shot_barricade_team: f48, shot_last_stand_team: f49 } } }
    unsafe fn store(self, to: *mut u8) { unsafe { let mut offset = 0;
offset = aligned(offset, <i64 as Crosses>::ALIGN); self.hp_a.store(to.add(offset)); offset += <i64 as Crosses>::SIZE;
offset = aligned(offset, <i64 as Crosses>::ALIGN); self.hp_b.store(to.add(offset)); offset += <i64 as Crosses>::SIZE;
offset = aligned(offset, <Answer_kind as Crosses>::ALIGN); self.kind.store(to.add(offset)); offset += <Answer_kind as Crosses>::SIZE;
offset = aligned(offset, <u64 as Crosses>::ALIGN); self.lead.store(to.add(offset)); offset += <u64 as Crosses>::SIZE;
offset = aligned(offset, <i64 as Crosses>::ALIGN); self.exits.store(to.add(offset)); offset += <i64 as Crosses>::SIZE;
offset = aligned(offset, <Answer_effect as Crosses>::ALIGN); self.effect.store(to.add(offset)); offset += <Answer_effect as Crosses>::SIZE;
offset = aligned(offset, <i64 as Crosses>::ALIGN); self.skip_a.store(to.add(offset)); offset += <i64 as Crosses>::SIZE;
offset = aligned(offset, <i64 as Crosses>::ALIGN); self.skip_b.store(to.add(offset)); offset += <i64 as Crosses>::SIZE;
offset = aligned(offset, <i64 as Crosses>::ALIGN); self.sky_cd.store(to.add(offset)); offset += <i64 as Crosses>::SIZE;
offset = aligned(offset, <i64 as Crosses>::ALIGN); self.wind_x.store(to.add(offset)); offset += <i64 as Crosses>::SIZE;
offset = aligned(offset, <i64 as Crosses>::ALIGN); self.wind_y.store(to.add(offset)); offset += <i64 as Crosses>::SIZE;
offset = aligned(offset, <Answer_winner as Crosses>::ALIGN); self.winner.store(to.add(offset)); offset += <Answer_winner as Crosses>::SIZE;
offset = aligned(offset, <i64 as Crosses>::ALIGN); self.arrivals.store(to.add(offset)); offset += <i64 as Crosses>::SIZE;
offset = aligned(offset, <i64 as Crosses>::ALIGN); self.cursor_a.store(to.add(offset)); offset += <i64 as Crosses>::SIZE;
offset = aligned(offset, <i64 as Crosses>::ALIGN); self.cursor_b.store(to.add(offset)); offset += <i64 as Crosses>::SIZE;
offset = aligned(offset, <Answer_last_sky as Crosses>::ALIGN); self.last_sky.store(to.add(offset)); offset += <Answer_last_sky as Crosses>::SIZE;
offset = aligned(offset, <i64 as Crosses>::ALIGN); self.map_seed.store(to.add(offset)); offset += <i64 as Crosses>::SIZE;
offset = aligned(offset, <String as Crosses>::ALIGN); self.match_id.store(to.add(offset)); offset += <String as Crosses>::SIZE;
offset = aligned(offset, <Answer_next_team as Crosses>::ALIGN); self.next_team.store(to.add(offset)); offset += <Answer_next_team as Crosses>::SIZE;
offset = aligned(offset, <i64 as Crosses>::ALIGN); self.rng_state.store(to.add(offset)); offset += <i64 as Crosses>::SIZE;
offset = aligned(offset, <Answer_shot_miss as Crosses>::ALIGN); self.shot_miss.store(to.add(offset)); offset += <Answer_shot_miss as Crosses>::SIZE;
offset = aligned(offset, <Answer_shot_proc as Crosses>::ALIGN); self.shot_proc.store(to.add(offset)); offset += <Answer_shot_proc as Crosses>::SIZE;
offset = aligned(offset, <i64 as Crosses>::ALIGN); self.stat_hits.store(to.add(offset)); offset += <i64 as Crosses>::SIZE;
offset = aligned(offset, <bool as Crosses>::ALIGN); self.dragon_hit.store(to.add(offset)); offset += <bool as Crosses>::SIZE;
offset = aligned(offset, <i64 as Crosses>::ALIGN); self.shot_angle.store(to.add(offset)); offset += <i64 as Crosses>::SIZE;
offset = aligned(offset, <i64 as Crosses>::ALIGN); self.shot_power.store(to.add(offset)); offset += <i64 as Crosses>::SIZE;
offset = aligned(offset, <i64 as Crosses>::ALIGN); self.stat_crits.store(to.add(offset)); offset += <i64 as Crosses>::SIZE;
offset = aligned(offset, <i64 as Crosses>::ALIGN); self.tornado_cd.store(to.add(offset)); offset += <i64 as Crosses>::SIZE;
offset = aligned(offset, <bool as Crosses>::ALIGN); self.barricade_a.store(to.add(offset)); offset += <bool as Crosses>::SIZE;
offset = aligned(offset, <bool as Crosses>::ALIGN); self.barricade_b.store(to.add(offset)); offset += <bool as Crosses>::SIZE;
offset = aligned(offset, <i64 as Crosses>::ALIGN); self.effect_seed.store(to.add(offset)); offset += <i64 as Crosses>::SIZE;
offset = aligned(offset, <Answer_last_global as Crosses>::ALIGN); self.last_global.store(to.add(offset)); offset += <Answer_last_global as Crosses>::SIZE;
offset = aligned(offset, <i64 as Crosses>::ALIGN); self.mist_a_left.store(to.add(offset)); offset += <i64 as Crosses>::SIZE;
offset = aligned(offset, <i64 as Crosses>::ALIGN); self.mist_a_used.store(to.add(offset)); offset += <i64 as Crosses>::SIZE;
offset = aligned(offset, <i64 as Crosses>::ALIGN); self.mist_b_left.store(to.add(offset)); offset += <i64 as Crosses>::SIZE;
offset = aligned(offset, <i64 as Crosses>::ALIGN); self.mist_b_used.store(to.add(offset)); offset += <i64 as Crosses>::SIZE;
offset = aligned(offset, <i64 as Crosses>::ALIGN); self.shot_damage.store(to.add(offset)); offset += <i64 as Crosses>::SIZE;
offset = aligned(offset, <Answer_shot_weapon as Crosses>::ALIGN); self.shot_weapon.store(to.add(offset)); offset += <Answer_shot_weapon as Crosses>::SIZE;
offset = aligned(offset, <i64 as Crosses>::ALIGN); self.stat_damage.store(to.add(offset)); offset += <i64 as Crosses>::SIZE;
offset = aligned(offset, <i64 as Crosses>::ALIGN); self.effect_turns.store(to.add(offset)); offset += <i64 as Crosses>::SIZE;
offset = aligned(offset, <Answer_next_shooter as Crosses>::ALIGN); self.next_shooter.store(to.add(offset)); offset += <Answer_next_shooter as Crosses>::SIZE;
offset = aligned(offset, <bool as Crosses>::ALIGN); self.shot_critical.store(to.add(offset)); offset += <bool as Crosses>::SIZE;
offset = aligned(offset, <i64 as Crosses>::ALIGN); self.shot_duration.store(to.add(offset)); offset += <i64 as Crosses>::SIZE;
offset = aligned(offset, <Answer_shot_hit_part as Crosses>::ALIGN); self.shot_hit_part.store(to.add(offset)); offset += <Answer_shot_hit_part as Crosses>::SIZE;
offset = aligned(offset, <Answer_shot_hit_team as Crosses>::ALIGN); self.shot_hit_team.store(to.add(offset)); offset += <Answer_shot_hit_team as Crosses>::SIZE;
offset = aligned(offset, <i64 as Crosses>::ALIGN); self.shot_impact_x.store(to.add(offset)); offset += <i64 as Crosses>::SIZE;
offset = aligned(offset, <i64 as Crosses>::ALIGN); self.shot_impact_y.store(to.add(offset)); offset += <i64 as Crosses>::SIZE;
offset = aligned(offset, <i64 as Crosses>::ALIGN); self.shot_dragon_clock.store(to.add(offset)); offset += <i64 as Crosses>::SIZE;
offset = aligned(offset, <Answer_shot_barricade_team as Crosses>::ALIGN); self.shot_barricade_team.store(to.add(offset)); offset += <Answer_shot_barricade_team as Crosses>::SIZE;
offset = aligned(offset, <Answer_shot_last_stand_team as Crosses>::ALIGN); self.shot_last_stand_team.store(to.add(offset)); offset += <Answer_shot_last_stand_team as Crosses>::SIZE;
 let _ = offset; let _ = to; } }
}
#[unsafe(export_name = "call")]
pub unsafe extern "C" fn the_call(at: *const u8) -> *mut u8 {
    unsafe {
        let input = <Input as Crosses>::load(at);
        let answer: Option<Answer> = module_source::call(input);
        let at = take_room(<Option<Answer> as Crosses>::SIZE, <Option<Answer> as Crosses>::ALIGN);
        answer.store(at);
        at
    }
}
