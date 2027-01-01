//! Linux wall samples and process CPU use for the same generated unary RPC
//! over OS TCP, a virtual cable or smoltcp tunneled in loopback UDP.
#[cfg(target_os = "linux")]
#[path = "../tests/support/http2_echo.rs"]
mod fixture;
#[cfg(target_os = "linux")]
#[path = "../tests/support/udp.rs"]
mod udp;

#[cfg(target_os = "linux")]
use fixture::{pb, request, stub, tls, Pair};
#[cfg(target_os = "linux")]
use std::time::{Duration, Instant};

#[cfg(target_os = "linux")]
fn usage() -> libc::rusage {
    let mut out = std::mem::MaybeUninit::uninit();
    // SAFETY: getrusage initializes the supplied rusage on success.
    unsafe {
        assert_eq!(libc::getrusage(libc::RUSAGE_SELF, out.as_mut_ptr()), 0);
        out.assume_init()
    }
}

#[cfg(target_os = "linux")]
fn us(time: libc::timeval) -> u64 {
    time.tv_sec as u64 * 1_000_000 + time.tv_usec as u64
}

#[cfg(target_os = "linux")]
async fn measure(
    Pair {
        echo,
        h2,
        server: _server,
    }: Pair,
    stack: &str,
    warm: usize,
    calls: usize,
    idle_ms: u64,
) {
    let unary = || async {
        let response = echo.unary(request("hello", 0)).await.unwrap();
        assert_eq!(response.message, "echo: hello");
    };
    for _ in 0..warm {
        unary().await;
    }

    let mut samples = Vec::with_capacity(calls);
    let before = h2.link_stats();
    let start = usage();
    for _ in 0..calls {
        let sent = Instant::now();
        unary().await;
        samples.push(sent.elapsed().as_nanos() as u64);
    }
    let end = usage();
    let delta = h2.link_stats().since(&before);
    let wire = delta.http2.unwrap();
    assert_eq!(wire.streams_opened, calls as u64);
    assert_eq!(h2.wire_stats().active_streams, 0);
    assert_eq!(delta.tcp.is_some(), stack != "os");

    // Give final acknowledgements a chance to drain before sampling idle CPU.
    let idle = if idle_ms != 0 {
        tokio::time::sleep(Duration::from_millis(50)).await;
        let t = Instant::now();
        let u0 = usage();
        tokio::time::sleep(Duration::from_millis(idle_ms)).await;
        let u1 = usage();
        Some(serde_json::json!({
            "elapsed_us": t.elapsed().as_micros(),
            "user_us": us(u1.ru_utime) - us(u0.ru_utime),
            "sys_us": us(u1.ru_stime) - us(u0.ru_stime),
            "cs": u1.ru_nvcsw - u0.ru_nvcsw,
        }))
    } else {
        None
    };

    let tcp = delta.tcp.map(|t| {
        serde_json::json!({
            "sent": t.frames_sent, "received": t.frames_received,
            "retransmits": t.tcp_retransmits,
        })
    });
    println!(
        "{}",
        serde_json::json!({
            "stack": stack, "tls": h2.scheme() == grpc_dc::http2::H2Scheme::Https,
            "warm": warm, "calls": calls,
            "user_us": us(end.ru_utime) - us(start.ru_utime),
            "sys_us": us(end.ru_stime) - us(start.ru_stime),
            "cs": end.ru_nvcsw - start.ru_nvcsw,
            "preempt": end.ru_nivcsw - start.ru_nivcsw,
            "h2sent": wire.frames_sent, "h2recv": wire.frames_received,
            "tcp": tcp, "idle": idle, "ns": samples,
        })
    );
}

#[cfg(target_os = "linux")]
#[tokio::main(flavor = "current_thread")]
async fn main() {
    use grpc_dc::http2::OsTcp;
    use std::net::{Ipv4Addr, SocketAddrV4};
    use tcp_sidecar::{Sidecar, LISTEN_PORT};

    let args: Vec<_> = std::env::args().skip(1).collect();
    let invalid = || -> ! {
        eprintln!("usage: http2_timing os|smoltcp|udp h2c|tls [warmup [calls [idle_ms]]]");
        std::process::exit(2)
    };
    if !(2..=5).contains(&args.len()) {
        invalid();
    }
    let number = |index: usize, default| {
        args.get(index).map_or(default, |s| {
            s.parse::<usize>().unwrap_or_else(|_| invalid())
        })
    };
    let stack = args[0].as_str();
    let warm = number(2, 16);
    let calls = number(3, 128);
    let idle = number(4, 0);
    if !matches!(stack, "os" | "smoltcp" | "udp")
        || warm > 100_000
        || !(1..=100_000).contains(&calls)
        || idle > 5_000
    {
        invalid();
    }
    let identity = match args[1].as_str() {
        "tls" => Some(tls::Identity::new()),
        "h2c" => None,
        _ => invalid(),
    };
    let id = identity.as_ref();
    let run = |pair| measure(pair, stack, warm, calls, idle as u64);
    tokio::time::timeout(Duration::from_secs(30 + (warm + calls) as u64), async {
        match stack {
            "os" => {
                let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
                let address = listener.local_addr().unwrap().to_string();
                fixture::run(&OsTcp, &listener, &address, id, run).await;
            }
            "smoltcp" => {
                let cable = Sidecar::new();
                let address = cable.server_addr().to_string();
                fixture::run(cable.dialer(), cable.listener(), &address, id, run).await;
            }
            "udp" => {
                let (client, server) = udp::pair();
                let address = SocketAddrV4::new(Ipv4Addr::from(udp::SERVER), LISTEN_PORT);
                fixture::run(&client, &server, &address.to_string(), id, run).await;
            }
            _ => unreachable!(),
        }
    })
    .await
    .expect("HTTP/2 timing run stalled");
}

#[cfg(not(target_os = "linux"))]
fn main() {
    eprintln!("http2_timing requires Linux for process CPU accounting");
    std::process::exit(2);
}
