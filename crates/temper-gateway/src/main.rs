//! The temper-gateway binary.
//!   temper-gateway serve <options>                    run the gateway (see config.rs)
//!   temper-gateway key <pem>                          write a new P-256 key, print its public x y (hex)
//!   temper-gateway sign <pem> <kid> <iss> <aud> <sub> [ttl_secs]   print a credential (for setup scripts)

use std::sync::Arc;
use temper_gateway::{config::Config, hub, router, temper::Temper, token, Gateway};

#[tokio::main]
async fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let code = match args.first().map(|s| s.as_str()) {
        Some("key") if args.len() == 2 => match token::new_key_file(&args[1]) {
            Ok((x, y)) => {
                println!("{x} {y}");
                0
            }
            Err(e) => {
                eprintln!("{e}");
                1
            }
        },
        Some("sign") if args.len() >= 6 => {
            let ttl = args.get(6).and_then(|t| t.parse().ok()).unwrap_or(3600);
            match token::Issuer::load(&args[1], &args[2], &args[3], &args[4]) {
                Ok(i) => {
                    println!("{}", i.sign(&args[5], ttl));
                    0
                }
                Err(e) => {
                    eprintln!("{e}");
                    1
                }
            }
        }
        Some("serve") => serve(&args[1..]).await,
        _ => {
            eprintln!("usage: temper-gateway serve <options> | key <pem> | sign <pem> <kid> <iss> <aud> <sub> [ttl]");
            2
        }
    };
    std::process::exit(code);
}

async fn serve(args: &[String]) -> i32 {
    let config = match Config::parse(args) {
        Ok(c) => c,
        Err(e) => {
            eprintln!("{e}");
            return 2;
        }
    };
    let issuer = match token::Issuer::load(&config.key, &config.kid, &config.issuer, &config.audience) {
        Ok(i) => i,
        Err(e) => {
            eprintln!("{e}");
            return 2;
        }
    };
    let listener = match tokio::net::TcpListener::bind(&config.listen).await {
        Ok(l) => l,
        Err(e) => {
            eprintln!("{}: {e}", config.listen);
            return 1;
        }
    };
    let addr = listener.local_addr().map(|a| a.to_string()).unwrap_or_default();
    let gw = Arc::new(Gateway {
        temper: Temper::new(&config.temper),
        config,
        issuer,
        hubs: hub::Hubs::default(),
        presence: hub::Presence::default(),
        sockets: hub::Sockets::default(),
        identities: hub::Identities::default(),
    });
    println!("temper-gateway listening on {addr}");
    let shutdown = async {
        let _ = tokio::signal::ctrl_c().await;
    };
    match axum::serve(listener, router(gw)).with_graceful_shutdown(shutdown).await {
        Ok(()) => 0,
        Err(e) => {
            eprintln!("{e}");
            1
        }
    }
}
