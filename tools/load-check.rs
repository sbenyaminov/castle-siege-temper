//! Runs Temper's ONE loader (temper_check::loader::load) on a filled spec and prints what it read or why it refused.
//! This is the same parse + type-check + IR lowering admission starts with, without the pinned-tool lock, so we can
//! iterate on a spec quickly. Built by tools/load-check.sh against vendor/temper's own libraries (no core edits).
use std::process::ExitCode;
use temper_check::loader::{BundleFile, load};
use temper_check::loader_checks::Ceilings;
use temper_ir::limits::DESTINATION_DEADLINE_CEILING;

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let Some(path) = args.first() else { eprintln!("usage: load-check <filled spec>"); return ExitCode::from(2) };
    let text = match std::fs::read_to_string(path) { Ok(t) => t, Err(e) => { eprintln!("{path}: {e}"); return ExitCode::from(2) } };
    // Any further arguments are module sources, bundled as modules/<file name> beside the spec.
    let mut files = vec![BundleFile { path: "spec.qnt".to_string(), text }];
    for extra in args.iter().skip(1) {
        let Ok(source) = std::fs::read_to_string(extra) else { eprintln!("{extra}: unreadable"); return ExitCode::from(2) };
        let name = std::path::Path::new(extra).file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
        files.push(BundleFile { path: format!("modules/{name}"), text: source });
    }
    let ceilings = Ceilings { destination_deadline: DESTINATION_DEADLINE_CEILING.value() };
    match load(&files, &ceilings) {
        Ok(admitted) => {
            println!("loaded: records={} moves={} rules={}", admitted.ir.records.len(), admitted.ir.actions.len(), admitted.ir.rules.len());
            ExitCode::SUCCESS
        }
        Err(why) => { println!("refused: {why:?}"); ExitCode::from(1) }
    }
}
