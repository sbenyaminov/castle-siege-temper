//! admit-dev: temper-admission's exact pipeline (vendor/temper/crates/temper-admission/src/bin/temper_admission.rs),
//! with ONE difference, kept outside vendor/ so Temper core is untouched: a tool whose bytes differ from the lock's row
//! is still run, and the verdict names it by its real sha256 and the version word "UNPINNED-dev-build". Everything else
//! (parse, rule proofs with cvc5/z3, the explorer, Verus over modules, module_compile, review, vacuity and seeds) is the
//! production code. A verdict from this tool is a development verdict: a node would refuse it, because a node compares
//! the verdict's tools with its own lock. We need it because module_compile's pinned sha256 could not be reproduced here.
//!
//! usage: admit-dev --bundle <file> --store <dir> [--stand-in-passes <file>]
use std::process::ExitCode;
use temper_admission::gate::{bundle_hash, verdict_under_the_stand_in};
use temper_admission::modules::{ModuleBuilder, ModuleToolPaths};
use temper_admission::review::StandInReviewer;
use temper_admission::solvers::Tools;
use temper_admission::store::journal;
use temper_admission::tool_lock::{LOCK, Resolved, ToolRefusal, UsedBy, compare_at, program_of};
use temper_admission::vacuity::SeedTools;
use temper_check::gate::ModuleTools;

fn on_path(program: &str) -> Option<(String, String)> {
    let path = std::env::var("PATH").ok()?;
    path.split(':').find_map(|dir| {
        let full = format!("{dir}/{program}");
        std::path::Path::new(&full).is_file().then(|| (dir.to_string(), full))
    })
}

fn resolve(name: &'static str, directory: String, path: String) -> Result<Resolved, String> {
    match compare_at(name, &path) {
        Ok(mut found) => {
            found.directory = directory;
            Ok(found)
        }
        Err(ToolRefusal::OtherBuild { sha256, .. }) => {
            eprintln!("admit-dev: {name} at {path} is NOT the pinned build (sha256 {sha256}); running it anyway");
            let row = *LOCK.iter().find(|row| row.name == name).ok_or("unlocked")?;
            Ok(Resolved { row, path, directory, read: Some(("UNPINNED-dev-build".to_string(), sha256)) })
        }
        Err(other) => Err(format!("{name}: {other:?}")),
    }
}

fn tools() -> Result<Vec<Resolved>, String> {
    let mut out = Vec::new();
    for row in LOCK.iter().filter(|row| row.used_by == UsedBy::Admission) {
        let (directory, path) = on_path(&program_of(row)).ok_or(format!("{} is not on PATH", row.name))?;
        out.push(resolve(row.name, directory, path)?);
    }
    let verus = out.iter().find(|one| one.row.name == "verus").map(|one| one.directory.clone()).ok_or("no verus")?;
    for row in LOCK {
        if let UsedBy::BesideVerus(file) = row.used_by {
            out.push(resolve(row.name, verus.clone(), format!("{verus}/{file}"))?);
        }
    }
    Ok(out)
}

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let (bundle_path, store, stand_in) = match args.as_slice() {
        [b, bundle, s, store] if b == "--bundle" && s == "--store" => (bundle.clone(), store.clone(), None),
        [b, bundle, s, store, p, list] if b == "--bundle" && s == "--store" && p == "--stand-in-passes" => {
            (bundle.clone(), store.clone(), Some(list.clone()))
        }
        _ => { eprintln!("usage: admit-dev --bundle <file> --store <dir> [--stand-in-passes <file>]"); return ExitCode::from(2) }
    };
    let tools = match tools() { Ok(t) => t, Err(why) => { println!("admit-dev: will not run: {why}"); return ExitCode::from(2) } };
    let Ok(bundle) = std::fs::read(&bundle_path) else { println!("admit-dev: will not run: unreadable bundle"); return ExitCode::from(2) };
    let hash = bundle_hash(&bundle);
    let reviewer = match stand_in {
        None => StandInReviewer::default(),
        Some(list) => match std::fs::read_to_string(&list).ok().and_then(|t| StandInReviewer::also_passing(&t).ok()) {
            Some(r) => r,
            None => { println!("admit-dev: will not run: bad stand-in list"); return ExitCode::from(2) }
        },
    };
    let pinned = tools.iter().map(|tool| tool.pinned()).collect();
    let path_of = |name: &str| tools.iter().find(|t| t.row.name == name).map(|t| t.path.clone()).unwrap_or_default();
    let found_in = |name: &str| tools.iter().find(|t| t.row.name == name).map(|t| (t.path.clone(), t.directory.clone())).unwrap_or_default();
    let solvers = Tools { cvc5: path_of("cvc5"), z3: path_of("z3"), ethos: String::new(), logos: String::new(), calculus: String::new(), scratch: String::new() };
    let ((verus, verus_dir), (rustc, rustc_dir)) = (found_in("verus"), found_in("rustc"));
    let mut paths = ModuleToolPaths::beside((&verus, &verus_dir), (&rustc, &rustc_dir), &path_of("module_compile"));
    paths.rust_verify = path_of("rust_verify");
    paths.verus_z3 = path_of("verus_z3");
    let mut builder = ModuleBuilder { tools: paths, store: store.clone(), artefacts: format!("{store}/{hash}"), given: Default::default() };
    let seeds = SeedTools { seeds: path_of("seeds") };
    let modules: &mut dyn ModuleTools = &mut builder;
    let record = verdict_under_the_stand_in(&bundle, (pinned, &solvers), (modules, reviewer, Some(&seeds)));
    let path = match journal(&store, &record) { Ok(p) => p, Err(_) => { println!("admit-dev: will not run: store"); return ExitCode::from(2) } };
    match &record.refused_at {
        Some(step) => { println!("admit-dev: refused {}: {step}: {path}", record.key.bundle); ExitCode::from(1) }
        None if !record.is_admitting() => {
            println!("admit-dev: refused {}: rejected {}: {path}", record.key.bundle, record.rejected_rules().join(" "));
            ExitCode::from(1)
        }
        None => { println!("admit-dev: admitted (UNPINNED dev verdict) {}: {path}", record.key.bundle); ExitCode::SUCCESS }
    }
}
