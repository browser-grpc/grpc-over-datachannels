use dc_webrtc::relay::{self, Limits, Relay};
use std::{
    env, io,
    net::SocketAddr,
    str::FromStr,
    time::Instant,
};

fn bad() -> io::Error {
    io::Error::new(io::ErrorKind::InvalidInput,"usage: dc-relay serve IP:PORT | issue SERVICE listen|dial TTL_SECONDS | expose LOOPBACK:PORT")
}
fn secret() -> io::Result<Vec<u8>> {
    env::var("GRPC_DC_RELAY_SECRET")
        .map(String::into_bytes)
        .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "missing GRPC_DC_RELAY_SECRET"))
}
fn setting<T: FromStr>(key: &str, default: T) -> io::Result<T> {
    match env::var(key) {
        Ok(v) => v
            .parse()
            .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, key.to_owned())),
        Err(env::VarError::NotPresent) => Ok(default),
        _ => Err(bad()),
    }
}
fn main() -> io::Result<()> {
    let args: Vec<_> = env::args().skip(1).collect();
    let monitor = env::var_os("GRPC_DC_MONITOR_URL").is_some();
    let announce = |s: String| {
        if monitor {
            eprintln!("{s}")
        } else {
            println!("{s}")
        }
    };
    match args.as_slice() {
        [cmd, scope, role, ttl] if cmd == "issue" && matches!(role.as_str(), "listen" | "dial") => {
            let (user, pass) = relay::issue(
                &secret()?,
                scope,
                role == "listen",
                ttl.parse().map_err(|_| bad())?,
            )?;
            println!("{user}\n{pass}");
            Ok(())
        }
        [cmd, addr] if cmd == "serve" => {
            let d = Limits::default();
            let limits = Limits {
                allocations: setting("GRPC_DC_RELAY_LIMIT", d.allocations)?,
                bytes_per_second: setting("GRPC_DC_RELAY_BYTES_PER_SECOND", d.bytes_per_second)?,
                lifetime: setting("GRPC_DC_RELAY_LIFETIME", d.lifetime)?,
            };
            let mut relay = Relay::bind(addr.parse().map_err(|_| bad())?, secret()?, limits)?;
            announce(format!("LISTEN {}", relay.address()));
            if monitor {
                println!("ready 1")
            }
            let mut last = Instant::now();
            let mut bytes = 0;
            loop {
                relay.poll()?;
                if monitor && last.elapsed().as_secs() >= 1 {
                    let u = relay.usage();
                    println!(
                        "relay {} {} {} {} {} 0 serving",
                        u.allocations,
                        limits.allocations,
                        ((u.bytes - bytes) as f64 / last.elapsed().as_secs_f64()) as u64,
                        limits.bytes_per_second,
                        u.denied
                    );
                    bytes = u.bytes;
                    last = Instant::now();
                }
            }
        }
        [cmd, addr] if cmd == "expose" => {
            let target: SocketAddr = addr.parse().map_err(|_| bad())?;
            if !target.ip().is_loopback() || target.port() == 0 {
                return Err(bad());
            }
            relay::supervise(target)
        }
        _ => Err(bad()),
    }
}
