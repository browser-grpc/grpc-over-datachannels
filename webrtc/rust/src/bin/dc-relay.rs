use dc_webrtc::relay::{self, Limits, Relay};
use std::{
    env,
    io::{self, Read, Write},
    net::SocketAddr,
    str::FromStr,
    time::Instant,
};

fn bad() -> io::Error {
    io::Error::new(io::ErrorKind::InvalidInput,"usage: dc-relay serve IP:PORT | pipe PUBLIC_IP:PORT | issue SERVICE listen|dial TTL_SECONDS | expose LOOPBACK:PORT")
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
// Private parent/child pipe. Header = transport byte, IPv4, port, payload
// length (network order). Zero-length TCP frames signal disconnection.
fn output(dst: SocketAddr, data: &[u8]) -> io::Result<usize> {
    let mut out = io::stdout().lock();
    let std::net::IpAddr::V4(ip) = dst.ip().to_canonical() else {
        return Err(bad());
    };
    out.write_all(&[u8::from(dst.is_ipv6())])?;
    out.write_all(&ip.octets())?;
    out.write_all(&dst.port().to_be_bytes())?;
    out.write_all(&(data.len() as u16).to_be_bytes())?;
    out.write_all(data)?;
    out.flush()?;
    Ok(data.len())
}
fn admission(relay: &mut Relay) -> io::Result<()> {
    let scopes = match env::var("GRPC_DC_RELAY_SCOPES") {
        Ok(s) => s.split(',').map(String::from).collect(),
        Err(env::VarError::NotPresent) => vec![],
        Err(_) => return Err(bad()),
    };
    relay.admission(scopes, setting("GRPC_DC_RELAY_PER_CREDENTIAL", 4)?)
}
fn pipe(addr: SocketAddr, limits: Limits) -> io::Result<()> {
    let mut relay = Relay::framed(addr, secret()?, limits, output)?;
    admission(&mut relay)?;
    let mut input = io::stdin().lock();
    let mut header = [0; 9];
    let mut payload = [0; 8192];
    io::stderr().write_all(b"PIPE READY\n")?;
    while input.read(&mut header[..1])? != 0 {
        input.read_exact(&mut header[1..])?;
        // A local control frame polls counters without any public socket.
        if header == [2, 0, 0, 0, 0, 0, 0, 0, 0] {
            let u = relay.current_usage();
            let mut out = io::stdout().lock();
            out.write_all(&[2, 0, 0, 0, 0, 0, 0, 0, 18])?;
            out.write_all(&(u.allocations as u16).to_be_bytes())?;
            out.write_all(&u.bytes.to_be_bytes())?;
            out.write_all(&u.denied.to_be_bytes())?;
            out.flush()?;
            continue;
        }
        let ip = std::net::Ipv4Addr::new(header[1], header[2], header[3], header[4]);
        let port = u16::from_be_bytes([header[5], header[6]]);
        let len = u16::from_be_bytes([header[7], header[8]]) as usize;
        if len >= payload.len() || header[0] > 1 || port == 0 {
            return Err(bad());
        }
        let src = if header[0] == 1 {
            SocketAddr::new(ip.to_ipv6_mapped().into(), port)
        } else {
            SocketAddr::new(ip.into(), port)
        };
        input.read_exact(&mut payload[..len])?;
        relay.receive(src, &payload[..len])?;
    }
    Ok(())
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
        [cmd, addr] if cmd == "serve" || cmd == "pipe" => {
            let d = Limits::default();
            let limits = Limits {
                allocations: setting("GRPC_DC_RELAY_LIMIT", d.allocations)?,
                bytes_per_second: setting("GRPC_DC_RELAY_BYTES_PER_SECOND", d.bytes_per_second)?,
                lifetime: setting("GRPC_DC_RELAY_LIFETIME", d.lifetime)?,
            };
            if cmd == "pipe" {
                return pipe(addr.parse().map_err(|_| bad())?, limits);
            }
            let mut relay = Relay::bind(addr.parse().map_err(|_| bad())?, secret()?, limits)?;
            admission(&mut relay)?;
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
