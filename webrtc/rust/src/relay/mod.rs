//! Opt-in paired UDP TURN service. Both ends allocate on the same server.
//! Relay addresses are virtual, never arbitrary network destinations.
use crate::crypto::{hmac_sha256, random_bytes};
use std::io;
use std::time::{SystemTime, UNIX_EPOCH};

mod server;
pub use server::{Limits, Relay, Usage};

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}
fn invalid(reason: &str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidInput, reason)
}
fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}
fn password(secret: &[u8], user: &str) -> String {
    hex(&hmac_sha256(secret, &[b"dc-relay/v1/", user.as_bytes()]))
}
fn valid_scope(scope: &str) -> bool {
    (1..=64).contains(&scope.len())
        && scope
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_-.".contains(&b))
}

/// Call only in a trusted issuer. Give each consumer its own temporary pair.
pub fn issue(
    secret: &[u8],
    scope: &str,
    listener: bool,
    seconds: u32,
) -> io::Result<(String, String)> {
    if secret.len() < 32 || !valid_scope(scope) || !(1..=86400).contains(&seconds) {
        return Err(invalid(
            "need a 32+ byte secret, service name and TTL of 1..86400 seconds",
        ));
    }
    let role = if listener { "listen" } else { "dial" };
    let user = format!(
        "{}:{scope}:{role}:{}",
        now() + seconds as u64,
        hex(&random_bytes(12))
    );
    let pass = password(secret, &user);
    Ok((user, pass))
}

mod expose;
pub use expose::Exposure;

mod config_gen;
pub use config_gen::{client_config, credentials, endpoint, mode, Mode};

/// Publish address changes on stdout (stderr under grpc-dc-monitor).
pub fn supervise(target: std::net::SocketAddr) -> io::Result<()> {
    use std::time::{Duration, Instant};
    let monitor = std::env::var_os("GRPC_DC_MONITOR_URL").is_some();
    let announce = |s: String| {
        if monitor {
            eprintln!("{s}")
        } else {
            println!("{s}")
        }
    };
    credentials()?;
    let mut delay = 1;
    loop {
        let run = || -> io::Result<()> {
            let creds = credentials()?;
            let cfg = client_config(creds.0, &creds.1, &creds.2)?;
            let mut e = Exposure::with_config(&cfg, target)?;
            announce(format!("RELAY {}", e.address()));
            if monitor {
                println!("ready 1")
            }
            let mut last = Instant::now();
            let mut bytes = 0;
            loop {
                e.poll()?;
                if last.elapsed().as_secs() >= 1 {
                    if monitor {
                        println!(
                            "relay 1 1 {} 0 0 {} listening",
                            ((e.bytes - bytes) as f64 / last.elapsed().as_secs_f64()) as u64,
                            e.latency.as_micros()
                        );
                    }
                    last = Instant::now();
                    bytes = e.bytes;
                    if credentials()? != creds {
                        return Ok(());
                    }
                }
            }
        };
        let start = Instant::now();
        let result = run();
        announce("WITHDRAW".into());
        if monitor {
            println!("ready 0\nrelay 0 1 0 0 0 0 recovering")
        }
        if std::env::var("GRPC_DC_RELAY_ONCE").as_deref() == Ok("1") {
            return result;
        }
        if start.elapsed().as_secs() > 4 {
            delay = 1
        }
        if let Err(err) = result {
            eprintln!("relay unavailable: {err}");
            std::thread::sleep(Duration::from_secs(delay));
            delay = (delay * 2).min(16);
        }
    }
}
