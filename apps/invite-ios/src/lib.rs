//! Single-socket companion for the browser Direct Echo example.
mod methods;
#[path = "../../../rust/gen/echo_pb.rs"]
mod pb;
#[path = "../../../rust/examples/echo_demo/pb_message_impl.rs"]
mod pb_message_impl;
mod rpc;
#[path = "../../../rust/gen/echo_grpc_dc.rs"]
mod stub;

use base64::{engine::general_purpose::URL_SAFE_NO_PAD as B64, Engine};
use dc_webrtc::{
    crypto::hmac_sha256,
    dcep::ChannelParams,
    ice::Candidate,
    peer::{Peer, PeerConfig},
    sdp::{generate, SessionDescription},
};
use futures_util::{stream, StreamExt};
use grpc_dc::{webrtc_transport::WebRtcDc, CallOptions, Channel};
use std::{
    ffi::{c_char, CStr},
    net::SocketAddr,
    sync::Arc,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

type Result<T> = std::result::Result<T, &'static str>;
struct Invite {
    remote: SocketAddr,
    expires: u64,
    sdp: SessionDescription,
}

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

fn parse(code: &str, time: u64) -> Option<Invite> {
    if code.len() > 160 || !code.is_ascii() {
        return None;
    }
    let mut fields = code.strip_prefix("grpc-dc://dial/")?.split('/');
    let version = fields.next()?;
    let ep = fields.next()?;
    let remote: SocketAddr = ep.parse().ok()?;
    if remote.to_string() != ep
        || remote.port() == 0
        || remote.ip().is_unspecified()
        || remote.ip().is_multicast()
    {
        return None;
    }
    let stamp = fields.next()?;
    let expires: u64 = stamp.parse().ok()?;
    if stamp.len() != 10 || expires <= time || expires > time + 660 {
        return None;
    }
    let ufrag = fields.next()?;
    let pwd = fields.next()?;
    let key = fields.next()?;
    if fields.next().is_some()
        || ufrag.len() != 8
        || pwd.len() != 24
        || !ufrag
            .bytes()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit())
        || !pwd.bytes().all(|c| c.is_ascii_alphanumeric())
    {
        return None;
    }
    let bytes = match (version, remote) {
        ("1", SocketAddr::V4(v4))
            if v4.ip().octets()[0] > 0
                && v4.ip().octets()[0] < 224
                && key.len() == 64
                && key.bytes().all(|c| c.is_ascii_hexdigit()) =>
        {
            (0..32)
                .map(|i| u8::from_str_radix(&key[2 * i..2 * i + 2], 16).ok())
                .collect::<Option<Vec<u8>>>()?
        }
        ("2", SocketAddr::V6(v6))
            if v6.scope_id() == 0
                && (v6.ip().is_loopback() || v6.ip().segments()[0] >> 13 == 1) =>
        {
            B64.decode(key).ok()?
        }
        _ => return None,
    };
    if bytes.len() != 32 {
        return None;
    }
    let fingerprint = bytes
        .iter()
        .map(|x| format!("{x:02X}"))
        .collect::<Vec<_>>()
        .join(":");
    Some(Invite {
        remote,
        expires,
        sdp: SessionDescription {
            ufrag: ufrag.into(),
            pwd: pwd.into(),
            fingerprint,
            setup: "passive".into(),
            candidates: vec![Candidate::host(remote, "1")],
            sctp_port: 5000,
        },
    })
}

fn answer(invite: &Invite, mapped: SocketAddr) -> String {
    let payload = format!(
        "grpc-dc://reply/1/{}/{}/{}",
        mapped, invite.sdp.ufrag, invite.expires
    );
    let tag = hmac_sha256(invite.sdp.pwd.as_bytes(), &[payload.as_bytes()]);
    format!("{payload}/{}", B64.encode(tag))
}

fn routes(code: &str, time: u64) -> Option<Vec<Invite>> {
    if let Some(raw) = code.strip_prefix("grpc-dc://dial/3/") {
        if code.len() > 180 {
            return None;
        }
        let (ipv6, other) = raw.split_once('/')?;
        let (ipv4, rest) = other.split_once('/')?;
        let (fields, key) = rest.rsplit_once('/')?;
        let hex = B64
            .decode(key)
            .ok()?
            .iter()
            .map(|v| format!("{v:02x}"))
            .collect::<String>();
        return Some(vec![
            parse(&format!("grpc-dc://dial/2/{ipv6}/{rest}"), time)?,
            parse(&format!("grpc-dc://dial/1/{ipv4}/{fields}/{hex}"), time)?,
        ]);
    }
    Some(vec![parse(code, time)?])
}

// Only retry before a channel exists. Never replay a submitted RPC.
fn run(
    code: &str,
    servers: &str,
    token: &str,
    method: &str,
    payloads: &str,
    turn: &str,
    report: impl Fn(&str),
) -> Result<String> {
    let endpoints = routes(code, now()).ok_or("Invalid or expired invitation")?;
    let request = if method.is_empty() {
        None
    } else {
        Some(rpc::parse(method, payloads)?)
    };
    let relay = if turn.is_empty() {
        None
    } else {
        let mut fields = turn.splitn(3, '\n');
        let (Some(address), Some(user), Some(pass)) = (fields.next(), fields.next(), fields.next())
        else {
            return Err("Invalid relay settings");
        };
        if address.is_empty() || user.is_empty() || pass.is_empty() {
            return Err("Incomplete relay settings");
        }
        Some(dc_webrtc::turn::TurnServerConfig::new(address, user, pass))
    };
    let direct_first = endpoints.len() > 1 || servers.starts_with("auto:");
    let servers = servers.strip_prefix("auto:").unwrap_or(servers);
    let mut attempts = Vec::new();
    if endpoints.len() == 2 {
        attempts.push((0, "", None));
    }
    let last = endpoints.len() - 1;
    let ipv4 = endpoints[last].remote.is_ipv4();
    if direct_first || servers.is_empty() || !ipv4 {
        attempts.push((last, "", None));
    }
    if ipv4 && !servers.is_empty() {
        attempts.push((last, servers, None));
    }
    if let Some(ref cfg) = relay {
        if !ipv4 {
            return Err("TURN fallback needs an IPv4 endpoint");
        }
        attempts.push((last, "", Some(cfg)));
    }
    let total = attempts.len();
    for (i, (index, stun, turn)) in attempts.into_iter().enumerate() {
        let invite = &endpoints[index];
        if now() >= invite.expires {
            return Err("Invitation expired");
        }
        let budget = if !stun.is_empty() {
            120
        } else if i + 1 < total {
            4
        } else {
            15
        };
        let peer = prepare(invite, stun, turn, &report);
        let mut peer = match peer {
            Ok(p) => p,
            Err(_) if i + 1 < total => continue,
            Err(e) => return Err(e),
        };
        let remaining = invite.expires.saturating_sub(now());
        if remaining == 0 {
            return Err("Invitation expired");
        }
        peer.set_ice_timeout(Duration::from_secs(remaining.min(budget)));
        let ep = match peer.connect() {
            Ok(ep) => Arc::new(ep),
            Err(e) if i + 1 < total && e.to_string() == "ICE nomination timed out" => continue,
            Err(_) => return Err("Direct ICE or pinned DTLS failed"),
        };
        return exchange(ep, invite, token, request);
    }
    Err("No available route")
}

fn prepare(
    invite: &Invite,
    servers: &str,
    turn: Option<&dc_webrtc::turn::TurnServerConfig>,
    report: &impl Fn(&str),
) -> Result<Peer> {
    // No host candidates are sent to a signaling service. Select the socket family
    // explicitly and gather on the very Peer that will run ICE and DTLS.
    let mut config = PeerConfig::default();
    config.local_ips = vec![if invite.remote.is_ipv4() {
        std::net::Ipv4Addr::LOCALHOST.into()
    } else {
        std::net::Ipv6Addr::LOCALHOST.into()
    }];
    let mut peer = Peer::new(config).map_err(|_| "UDP unavailable")?;
    if let Some(cfg) = turn {
        if !peer
            .allocate_turn(cfg, Duration::from_secs(5))
            .map_err(|_| "TURN allocation failed")?
        {
            return Err("No TURN allocation");
        }
    }
    if !servers.is_empty() {
        if !invite.remote.is_ipv4() {
            return Err("Return codes require IPv4");
        }
        let mut mapped = None;
        for server in servers.split(',') {
            let observed = peer
                .probe_srflx(server, Duration::from_secs(3))
                .map_err(|_| "STUN failed")?
                .ok_or("STUN timed out")?;
            if !observed.is_ipv4() || observed.port() == 0 || mapped.is_some_and(|m| m != observed)
            {
                return Err("No stable UDP mapping");
            }
            mapped = Some(observed);
        }
        report(&answer(invite, mapped.ok_or("No UDP mapping")?));
    }
    if now() >= invite.expires {
        return Err("Invitation expired");
    }
    // ICE-lite: we nominate the pair and act as the DTLS client.
    peer.create_offer();
    peer.handle_answer(&generate(&invite.sdp, false))
        .map_err(|_| "Bad endpoint")?;
    Ok(peer)
}

fn exchange(
    ep: Arc<dc_webrtc::endpoint::DcEndpoint>,
    invite: &Invite,
    token: &str,
    request: Option<rpc::Request<'_>>,
) -> Result<String> {
    let result = (|| {
        if now() >= invite.expires {
            return Err("Invitation expired");
        }
        let handle = ep
            .open_channel(ChannelParams {
                label: "grpc".into(),
                ..Default::default()
            })
            .map_err(|_| "Channel failed")?;
        let transport = Arc::new(WebRtcDc::new(ep.clone(), handle));
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_time()
            .build()
            .map_err(|_| "Runtime unavailable")?;
        rt.block_on(async {
            let channel = Channel::new(transport);
            tokio::time::timeout(Duration::from_secs(12), async {
                if let Some(req) = request {
                    return rpc::call(channel, req, token).await;
                }
                echo(stub::EchoClient::new(channel), token).await?;
                Ok("4 RPC modes passed".to_string())
            })
            .await
            .map_err(|_| "RPC timeout")?
        })
    })();
    ep.shutdown();
    result
}

async fn echo(client: stub::EchoClient, token: &str) -> Result<()> {
    let req = |text: &str, count: i32| pb::EchoRequest {
        message: text.into(),
        count,
        ..Default::default()
    };
    let options = || {
        let mut opts = CallOptions::default();
        if !token.is_empty() {
            opts.metadata
                .insert("authorization".into(), format!("Bearer {token}"));
        }
        opts
    };
    let word = format!("native-{}", dc_webrtc::crypto::random_u64());
    let unary = client
        .unary_with_options(req(&word, 0), options())
        .await
        .map_err(|_| "Unary failed")?;
    if unary.message != word && unary.message != format!("echo: {word}") {
        return Err("Wrong unary result");
    }
    let mut ticks = client
        .server_stream_with_options(req("tick", 3), options())
        .await
        .map_err(|_| "Server stream failed")?;
    for i in 0..3 {
        if ticks.next().await.and_then(|v| v.ok()).map(|v| v.index) != Some(i) {
            return Err("Wrong server stream");
        }
    }
    if ticks.next().await.is_some() {
        return Err("Unexpected server data");
    }
    let parts = || stream::iter([req("one", 0), req("two", 0)]);
    let joined = client
        .client_stream_with_options(parts(), options())
        .await
        .map_err(|_| "Client stream failed")?;
    if joined.index != 2 && joined.message != "one+two" {
        return Err("Wrong client stream");
    }
    let mut replies = client
        .bidi_with_options(parts(), options())
        .await
        .map_err(|_| "Bidi failed")?;
    for text in ["one", "two"] {
        if replies
            .next()
            .await
            .and_then(|v| v.ok())
            .map(|v| v.message)
            .as_deref()
            != Some(text)
        {
            return Err("Wrong bidi result");
        }
    }
    if replies.next().await.is_some() {
        return Err("Unexpected bidi data");
    }
    Ok(())
}

/// Blocking operation for the app worker thread. Callback data is valid only
/// until the callback returns. The caller supplies the trusted STUN list.
pub fn invoke(
    code: &str,
    servers: &str,
    token: &str,
    method: &str,
    payloads: &str,
    turn: &str,
    report: impl Fn(&str),
) -> Result<String> {
    std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        run(code, servers, token, method, payloads, turn, report)
    }))
    .unwrap_or(Err("Native transport failed"))
}

#[no_mangle]
pub extern "C" fn dc_methods() -> *const c_char {
    static MENU: std::sync::OnceLock<std::ffi::CString> = std::sync::OnceLock::new();
    MENU.get_or_init(|| std::ffi::CString::new(rpc::menu()).unwrap())
        .as_ptr()
}

/// # Safety
/// All pointers must name valid NUL-terminated UTF-8 strings for the call.
/// The callback must copy its arguments before returning.
#[no_mangle]
pub unsafe extern "C" fn dc_rpc(
    code: *const c_char,
    servers: *const c_char,
    token: *const c_char,
    method: *const c_char,
    payloads: *const c_char,
    turn: *const c_char,
    event: extern "C" fn(i32, *const c_char),
) {
    let send = |kind, value: &str| {
        if let Ok(c) = std::ffi::CString::new(value) {
            event(kind, c.as_ptr())
        }
    };
    let [Some(code), Some(servers), Some(token), Some(method), Some(payloads), Some(turn)] =
        [code, servers, token, method, payloads, turn].map(|p| {
            if p.is_null() {
                None
            } else {
                unsafe { CStr::from_ptr(p) }.to_str().ok()
            }
        })
    else {
        send(-1, "Invalid input");
        return;
    };
    match invoke(code, servers, token, method, payloads, turn, |s| send(0, s)) {
        Ok(result) => send(1, &result),
        Err(e) => send(-1, e),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn strict_invitation() {
        let now = 1900000000;
        let code = format!(
            "grpc-dc://dial/1/192.168.1.2:4400/1900000010/abcde123/{}/{}",
            "x".repeat(24),
            "00".repeat(32)
        );
        let inv = parse(&code, now).unwrap();
        assert!(answer(&inv, "192.168.1.1:12345".parse().unwrap())
            .starts_with("grpc-dc://reply/1/192.168.1.1:12345/abcde123/1900000010/"));
        assert!(parse(&code, now + 10).is_none());
        assert!(parse(&code, now - 660).is_none());
        for bad in [
            code.replace("192.168.1.2", "example.org"),
            code.replace("abcde123", "ABCde123"),
            code.replace("4400", "0"),
            format!("{code}?t=1"),
            code.replace("dial", "reply"),
            code.replace(&"00".repeat(32), &"+1".repeat(32)),
        ] {
            assert!(parse(&bad, now).is_none());
        }
        let ipv6 = code
            .replace("1/192.168.1.2", "2/[2001:db9::2]")
            .replace(&"00".repeat(32), &B64.encode([0; 32]));
        assert!(parse(&ipv6, now).unwrap().remote.is_ipv6());
    }
}
