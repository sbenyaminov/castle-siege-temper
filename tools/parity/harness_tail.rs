
// ── Parity harness exports (NOT part of the Temper module; compiled only into tools/parity/out/harness.wasm) ──
// The same module source, built by the same pinned rustc for the same wasm32-unknown-unknown target (so the same f64
// sin/cos/atan2 code), wrapped with a tiny text protocol that Node drives next to the original TypeScript engine.
use module_source::*;

static mut OUT: Vec<u8> = Vec::new();

#[no_mangle]
pub extern "C" fn alloc_bytes(n: usize) -> *mut u8 { let mut v: Vec<u8> = Vec::with_capacity(n); let p = v.as_mut_ptr(); core::mem::forget(v); p }
#[no_mangle]
pub extern "C" fn out_len() -> usize { unsafe { (*core::ptr::addr_of!(OUT)).len() } }
#[no_mangle]
pub extern "C" fn out_ptr() -> *const u8 { unsafe { (*core::ptr::addr_of!(OUT)).as_ptr() } }

fn num(s: &str) -> f64 { s.parse::<f64>().unwrap_or(0.0) }
fn int(s: &str) -> i64 { s.parse::<i64>().unwrap_or(0) }

fn shot(t: &[&str]) -> String {
    // team weapon angle power wind wind_y effect effect_seed clock bar_a bar_b map_seed
    let effect = int(t[6]) as u8;
    let w = Weather { effect, turns: 1, seed: int(t[7]) as u32, tornado_cd: 0, sky_cd: 0, last_sky: 0, last_global: 0 };
    let (vortex, dragon, sky) = hazards(&w);
    let s = ShotIn { team: int(t[0]) as u8, weapon: int(t[1]) as u8, angle: num(t[2]), power: num(t[3]), wind: num(t[4]), wind_y: num(t[5]),
        vortex, dragon, sky, clock_ms: num(t[8]), bar_a: t[9] == "1", bar_b: t[10] == "1" };
    let map = map_from_seed(int(t[11]) as u32);
    let r = simulate_shot(&map, &s);
    format!("{} {} {} {} {} {} {} {}", r.hit_team, r.part, r.miss, r.barricade_team, r.impact_x, r.impact_y, r.duration_ms, if r.captured { 1 } else { 0 })
}

fn eff_in(n: i64) -> Input_effect { match n { 1 => Input_effect::Tornado, 2 => Input_effect::RiverDragon, 3 => Input_effect::BloodMoon, 4 => Input_effect::DarkMoon, 5 => Input_effect::HeavyStorm, _ => Input_effect::NoEffect } }
fn lg_in(n: i64) -> Input_last_global { match n { 1 => Input_last_global::Tornado, 2 => Input_last_global::RiverDragon, 3 => Input_last_global::BloodMoon, 4 => Input_last_global::DarkMoon, 5 => Input_last_global::HeavyStorm, _ => Input_last_global::NoEffect } }
fn ls_in(n: i64) -> Input_last_sky { match n { 3 => Input_last_sky::BloodMoon, 4 => Input_last_sky::DarkMoon, 5 => Input_last_sky::HeavyStorm, _ => Input_last_sky::NoEffect } }

fn call_text(t: &[&str]) -> String {
    let mut i = Input { now: 0, hp_a: 0, hp_b: 0, kind: Input_kind::AskShot, effect: Input_effect::NoEffect, max_hp: 300, p_team: Vec::new(), skip_a: 0, skip_b: 0,
        sky_cd: 0, weapon: Input_weapon::BallistaArrow, wind_x: 0, wind_y: 0, ai_team: Input_ai_team::None, shooter: Input_shooter::NoShooter, turn_no: 0,
        cursor_a: -1, cursor_b: -1, last_sky: Input_last_sky::NoEffect, map_seed: 0, p_joined: Vec::new(), p_online: Vec::new(), rng_state: 0,
        turn_team: Input_turn_team::TeamA, started_at: 0, tornado_cd: 0, angle_milli: 0, barricade_a: true, barricade_b: true, effect_seed: 0,
        last_global: Input_last_global::NoEffect, mist_a_left: 0, mist_a_used: 0, mist_b_left: 0, mist_b_used: 0, power_milli: 0, effect_turns: 0,
        wind_enabled: true, castle_max_hp: 300, effects_enabled: true };
    for kv in t {
        let mut it = kv.splitn(2, '=');
        let k = it.next().unwrap_or("");
        let v = it.next().unwrap_or("");
        match k {
            "kind" => i.kind = match v { "start" => Input_kind::AskStart, "ai" => Input_kind::AskAiShot, "advance" => Input_kind::AskAdvance, _ => Input_kind::AskShot },
            "now" => i.now = int(v), "hp_a" => i.hp_a = int(v), "hp_b" => i.hp_b = int(v), "max_hp" => i.max_hp = int(v), "castle_max_hp" => i.castle_max_hp = int(v),
            "skip_a" => i.skip_a = int(v), "skip_b" => i.skip_b = int(v), "sky_cd" => i.sky_cd = int(v), "tornado_cd" => i.tornado_cd = int(v),
            "weapon" => i.weapon = match v { "1" => Input_weapon::CatapultBoulder, "2" => Input_weapon::ArcaneFireball, "3" => Input_weapon::DragonStrike, _ => Input_weapon::BallistaArrow },
            "wind_x" => i.wind_x = int(v), "wind_y" => i.wind_y = int(v),
            "ai" => i.ai_team = match v { "0" => Input_ai_team::Some(Input_ai_team_Some::TeamA), "1" => Input_ai_team::Some(Input_ai_team_Some::TeamB), _ => Input_ai_team::None },
            "turn_no" => i.turn_no = int(v), "cursor_a" => i.cursor_a = int(v), "cursor_b" => i.cursor_b = int(v),
            "map_seed" => i.map_seed = int(v), "rng" => i.rng_state = int(v), "started_at" => i.started_at = int(v),
            "turn_team" => i.turn_team = if v == "1" { Input_turn_team::TeamB } else { Input_turn_team::TeamA },
            "angle" => i.angle_milli = int(v), "power" => i.power_milli = int(v), "bar_a" => i.barricade_a = v == "1", "bar_b" => i.barricade_b = v == "1",
            "effect" => i.effect = eff_in(int(v)), "effect_turns" => i.effect_turns = int(v), "effect_seed" => i.effect_seed = int(v),
            "last_global" => i.last_global = lg_in(int(v)), "last_sky" => i.last_sky = ls_in(int(v)),
            "mist" => { let p: Vec<i64> = v.split(':').map(int).collect(); i.mist_a_left = p[0]; i.mist_a_used = p[1]; i.mist_b_left = p[2]; i.mist_b_used = p[3]; }
            "wind_on" => i.wind_enabled = v == "1", "effects_on" => i.effects_enabled = v == "1",
            "p" => { let p: Vec<&str> = v.split(':').collect();
                     i.p_team.push((p[0].to_string(), if p[1] == "1" { Input_p_team_value::TeamB } else { Input_p_team_value::TeamA }));
                     i.p_online.push((p[0].to_string(), p[2] == "1")); i.p_joined.push((p[0].to_string(), int(p[3]))); }
            _ => {}
        }
    }
    match call(i) {
        None => "none".to_string(),
        Some(a) => {
            let team = |t: &Answer_next_team| match t { Answer_next_team::TeamA => 0, Answer_next_team::TeamB => 1 };
            let opt = |s: Option<u8>| match s { Some(x) => x as i64, None => 2 };
            let shooter = match &a.next_shooter { Answer_next_shooter::Human(id) => id.clone(), Answer_next_shooter::Bot => "@ai".to_string(), Answer_next_shooter::NoShooter => "@none".to_string() };
            let ef = |e: &Answer_effect| match e { Answer_effect::NoEffect => 0, Answer_effect::Tornado => 1, Answer_effect::RiverDragon => 2, Answer_effect::BloodMoon => 3, Answer_effect::DarkMoon => 4, Answer_effect::HeavyStorm => 5 };
            let lg = match a.last_global { Answer_last_global::NoEffect => 0, Answer_last_global::Tornado => 1, Answer_last_global::RiverDragon => 2, Answer_last_global::BloodMoon => 3, Answer_last_global::DarkMoon => 4, Answer_last_global::HeavyStorm => 5 };
            let ls = match a.last_sky { Answer_last_sky::BloodMoon => 3, Answer_last_sky::DarkMoon => 4, Answer_last_sky::HeavyStorm => 5, _ => 0 };
            let winner = opt(match a.winner { Answer_winner::Some(Answer_winner_Some::TeamA) => Some(0), Answer_winner::Some(Answer_winner_Some::TeamB) => Some(1), Answer_winner::None => None });
            let ht = opt(match a.shot_hit_team { Answer_shot_hit_team::Some(Answer_shot_hit_team_Some::TeamA) => Some(0), Answer_shot_hit_team::Some(Answer_shot_hit_team_Some::TeamB) => Some(1), Answer_shot_hit_team::None => None });
            let bt = opt(match a.shot_barricade_team { Answer_shot_barricade_team::Some(Answer_shot_barricade_team_Some::TeamA) => Some(0), Answer_shot_barricade_team::Some(Answer_shot_barricade_team_Some::TeamB) => Some(1), Answer_shot_barricade_team::None => None });
            let st = opt(match a.shot_last_stand_team { Answer_shot_last_stand_team::Some(Answer_shot_last_stand_team_Some::TeamA) => Some(0), Answer_shot_last_stand_team::Some(Answer_shot_last_stand_team_Some::TeamB) => Some(1), Answer_shot_last_stand_team::None => None });
            let part = match a.shot_hit_part { Answer_shot_hit_part::NoPart => 0, Answer_shot_hit_part::Tower => 1, Answer_shot_hit_part::Roof => 2, Answer_shot_hit_part::Core => 3 };
            let miss = match a.shot_miss { Answer_shot_miss::NoMiss => 0, Answer_shot_miss::MissGround => 1, Answer_shot_miss::MissRiver => 2, Answer_shot_miss::MissSpikes => 3, Answer_shot_miss::MissOffmap => 4, Answer_shot_miss::MissTimeout => 5, Answer_shot_miss::MissDragonBlock => 6, Answer_shot_miss::MissBarricade => 7 };
            let pr = match a.shot_proc { Answer_shot_proc::NoProc => 0, Answer_shot_proc::CritProc => 1, Answer_shot_proc::BurnProc => 2 };
            let wp = match a.shot_weapon { Answer_shot_weapon::BallistaArrow => 0, Answer_shot_weapon::CatapultBoulder => 1, Answer_shot_weapon::ArcaneFireball => 2, Answer_shot_weapon::DragonStrike => 3 };
            format!("rng={} match_id={} map_seed={} wind_x={} wind_y={} hp_a={} hp_b={} bar_a={} bar_b={} mist={}:{}:{}:{} effect={} effect_turns={} effect_seed={} last_global={} last_sky={} tornado_cd={} sky_cd={} next_team={} shooter={} cursor_a={} cursor_b={} skip_a={} skip_b={} winner={} dragon_hit={} exits={} arrivals={} lead={} stat_hits={} stat_crits={} stat_damage={} weapon={} angle={} power={} hit_team={} part={} miss={} damage={} critical={} proc={} bar_team={} stand_team={} impact_x={} impact_y={} duration={} dragon_clock={}",
                a.rng_state, a.match_id, a.map_seed, a.wind_x, a.wind_y, a.hp_a, a.hp_b, a.barricade_a as i32, a.barricade_b as i32, a.mist_a_left, a.mist_a_used, a.mist_b_left, a.mist_b_used,
                ef(&a.effect), a.effect_turns, a.effect_seed, lg, ls, a.tornado_cd, a.sky_cd, team(&a.next_team), shooter, a.cursor_a, a.cursor_b, a.skip_a, a.skip_b, winner,
                a.dragon_hit as i32, a.exits, a.arrivals, a.lead, a.stat_hits, a.stat_crits, a.stat_damage, wp, a.shot_angle, a.shot_power, ht, part, miss, a.shot_damage,
                a.shot_critical as i32, pr, bt, st, a.shot_impact_x, a.shot_impact_y, a.shot_duration, a.shot_dragon_clock)
        }
    }
}

#[no_mangle]
pub extern "C" fn run(p: *const u8, n: usize) {
    let text = unsafe { core::str::from_utf8_unchecked(core::slice::from_raw_parts(p, n)) };
    let t: Vec<&str> = text.split_whitespace().collect();
    let out = if t.is_empty() { String::new() } else if t[0] == "shot" { shot(&t[1..]) } else { call_text(&t[1..]) };
    unsafe { *core::ptr::addr_of_mut!(OUT) = out.into_bytes(); }
}
