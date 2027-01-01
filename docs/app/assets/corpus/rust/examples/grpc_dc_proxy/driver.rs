//! Shared native HTTP/2 driver. The OS example and the optional smoltcp
//! binary use the same proxy logic for both WebRTC and generated stdio peers.
#[path = "monitor.rs"]
mod monitor;
use grpc_dc::{
    dcs1::{Dcs1Schema, Dcs1Transport},
    http2::{proxy, H2ClientConn, OsTcp, TcpAcceptor, TcpDialer},
    http2_tls::{Client, Server},
    webrtc_direct::{accept_direct_transport, direct_client, direct_listener},
    DcTransport, Endpoint, Status, StreamDc, StreamIdParity,
};
use std::{collections::BTreeMap, path::Path, process::Stdio, sync::Arc, time::Duration};
use tokio::{
    net::TcpListener,
    process::{Child, Command},
};

pub type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;
type TestPolicy = fn(&str) -> Result<Client>;

enum Mode {
    Serve {
        host: String,
        port: u16,
        tls: Option<Server>,
    },
    Dial {
        authority: String,
        tls: Option<Client>,
    },
}

enum Peer {
    Direct(String),
    Command(Vec<String>),
}

pub struct Options {
    monitor: bool,
    mode: Mode,
    peer: Peer,
    dc_codec: Option<Dcs1Schema>,
    http2_codec: Option<Dcs1Schema>,
    pub virtual_link: Option<VirtualLink>,
}

#[derive(Debug)]
pub struct VirtualLink {
    pub bind: std::net::SocketAddr,
    pub peer: std::net::SocketAddr,
    pub ip: std::net::IpAddr,
    pub port: Option<u16>,
}

// HTTP/2 authorities bracket IPv6 literals. TLS certificate names do not.
fn tls_host(authority: &str) -> &str {
    let host = authority
        .rsplit_once(':')
        .map_or(authority, |(host, _)| host);
    host.strip_prefix('[')
        .and_then(|name| name.strip_suffix(']'))
        .unwrap_or(host)
}

fn invalid(reason: &str) -> Box<dyn std::error::Error> {
    Status::invalid_argument(reason).into()
}

impl Options {
    pub fn parse(test_policy: Option<TestPolicy>) -> Result<Self> {
        Self::from_args(std::env::args().skip(1), test_policy)
    }

    fn from_args(
        mut args: impl Iterator<Item = String>,
        test_policy: Option<TestPolicy>,
    ) -> Result<Self> {
        let mut values = BTreeMap::new();
        let mut cmd = Vec::new();
        while let Some(key) = args.next() {
            if key == "--" {
                cmd.extend(args);
                if cmd.is_empty() {
                    return Err(invalid("expected a command after --"));
                }
                break;
            }
            let value = match key.as_str() {
                "--http2-tls" | "--insecure-skip-verify" | "--monitor" => String::new(),
                "--http2" | "--host" | "--http2-dial" | "--dc-dial" | "--dc-listen"
                | "--tls-ca" | "--tls-server-name" | "--tls-cert" | "--tls-key" | "--tcp-stack"
                | "--dc-codec" | "--http2-codec" | "--dcs1-descriptor" | "--udp-bind"
                | "--udp-peer" | "--virtual-ip" => args
                    .next()
                    .filter(|v| !v.is_empty() && !v.starts_with("--"))
                    .ok_or_else(|| invalid(&format!("expected value for {key}")))?,
                _ => {
                    return Err(invalid(
                        "unexpected argument. Use --dc-dial, --dc-listen or -- COMMAND",
                    ))
                }
            };
            if values.insert(key, value).is_some() {
                return Err(invalid("repeated proxy option"));
            }
        }
        let monitor = values.remove("--monitor").is_some();
        let parse_codec = |v: Option<String>| -> Result<bool> {
            match v.as_deref() {
                None | Some("protobuf") => Ok(false),
                Some("dcs1") => Ok(true),
                _ => Err(invalid("expected codec protobuf or dcs1")),
            }
        };
        let dc = parse_codec(values.remove("--dc-codec"))?;
        let h2 = parse_codec(values.remove("--http2-codec"))?;
        let schema = if dc || h2 {
            let file = values
                .remove("--dcs1-descriptor")
                .ok_or_else(|| invalid("DCS1 requires --dcs1-descriptor FILE"))?;
            Some(Dcs1Schema::from_binding(&std::fs::read(file)?)?)
        } else {
            None
        };
        let smol = match values.remove("--tcp-stack").as_deref() {
            None | Some("os") => false,
            Some("smoltcp") => true,
            _ => return Err(invalid("--tcp-stack must be os or smoltcp")),
        };
        let mode = if let Some(authority) = values.remove("--http2-dial") {
            let tls = if values.remove("--http2-tls").is_some() {
                let name = values.remove("--tls-server-name");
                let name = name.as_deref().unwrap_or_else(|| tls_host(&authority));
                Some(if values.remove("--insecure-skip-verify").is_some() {
                    test_policy.ok_or_else(|| invalid("use --tls-ca for a private trust root"))?(
                        name,
                    )?
                } else {
                    let ca = values.remove("--tls-ca");
                    Client::new(name, ca.as_deref().map(Path::new))?
                })
            } else {
                None
            };
            Mode::Dial { authority, tls }
        } else {
            let tls = match (values.remove("--tls-cert"), values.remove("--tls-key")) {
                (Some(cert), Some(key)) => Some(Server::new(Path::new(&cert), Path::new(&key))?),
                (None, None) => None,
                _ => return Err(invalid("provide both --tls-cert and --tls-key")),
            };
            let host = if smol { None } else { values.remove("--host") };
            let port = values
                .remove("--http2")
                .map(|p| p.parse())
                .transpose()?
                .unwrap_or(50051);
            Mode::Serve {
                host: host.unwrap_or_else(|| "127.0.0.1".into()),
                port,
                tls,
            }
        };
        let inbound = match mode {
            Mode::Serve { port, .. } => Some(port),
            Mode::Dial { .. } => None,
        };
        let peer = if !cmd.is_empty() {
            Peer::Command(cmd)
        } else if inbound.is_some() {
            Peer::Direct(
                values
                    .remove("--dc-dial")
                    .ok_or_else(|| invalid("expected --dc-dial MULTIADDR or -- SERVER_COMMAND"))?,
            )
        } else {
            let port: u16 = values
                .remove("--dc-listen")
                .ok_or_else(|| invalid("expected --dc-listen PORT or -- CLIENT_COMMAND"))?
                .parse()?;
            Peer::Direct(format!("127.0.0.1:{port}"))
        };
        let virtual_link = if smol {
            let mut take = |key: &str| {
                values
                    .remove(key)
                    .ok_or_else(|| invalid(&format!("smoltcp requires {key}")))
            };
            let link = VirtualLink {
                bind: take("--udp-bind")?.parse()?,
                peer: take("--udp-peer")?.parse()?,
                ip: take("--virtual-ip")?.parse()?,
                port: inbound,
            };
            if link.bind.is_ipv4() != link.peer.is_ipv4() {
                return Err(invalid("UDP bind and peer must use the same IP family"));
            }
            if let Mode::Dial { authority, .. } = &mode {
                let dest = authority.parse::<std::net::SocketAddr>().map_err(|_| {
                    invalid("smoltcp needs a virtual IP and port, e.g. [fd00:dc::2]:8443")
                })?;
                if dest.is_ipv4() != link.ip.is_ipv4()
                    || dest.port() == 0
                    || dest.ip().is_unspecified()
                {
                    return Err(invalid(
                        "expected a nonzero virtual peer in the local virtual IP family",
                    ));
                }
            }
            if link.bind == link.peer
                || link.peer.port() == 0
                || link.peer.ip().is_unspecified()
                || link.ip.is_unspecified()
                || link.port == Some(0)
            {
                return Err(invalid(
                    "invalid virtual link. Specify a distinct UDP peer and nonzero ports",
                ));
            }
            Some(link)
        } else {
            None
        };
        // Includes a TLS-only option on a plaintext command. Never ignore it.
        if let Some(key) = values.keys().next() {
            return Err(invalid(&format!(
                "option {key} does not apply to the selected mode"
            )));
        }
        Ok(Self {
            monitor,
            dc_codec: schema.clone().filter(|_| dc),
            http2_codec: schema.filter(|_| h2),
            mode,
            peer,
            virtual_link,
        })
    }

    fn dc(&self, transport: Arc<dyn DcTransport>) -> Arc<dyn DcTransport> {
        match &self.dc_codec {
            Some(schema) => Arc::new(Dcs1Transport::new(transport, schema.clone())),
            None => transport,
        }
    }

    pub async fn run_os(&self) -> Result<()> {
        if self.virtual_link.is_some() {
            return Err(invalid(
                "build grpc-dc-h2 in proxy/tcp-sidecar for --tcp-stack smoltcp",
            ));
        }
        match &self.mode {
            Mode::Serve { host, port, .. } => {
                let listener = TcpListener::bind((host.as_str(), *port)).await?;
                let addr = listener.local_addr()?;
                self.serve(&listener, &addr.to_string()).await
            }
            Mode::Dial { .. } => self.dial(&OsTcp).await,
        }
    }

    pub async fn serve(&self, listener: &impl TcpAcceptor, address: &str) -> Result<()> {
        let Mode::Serve { tls, .. } = &self.mode else {
            return Err(invalid("missing HTTP/2 listener"));
        };
        let (transport, child): (Arc<dyn DcTransport>, _) = match &self.peer {
            Peer::Direct(addr) => (direct_client(addr).await?, None),
            Peer::Command(cmd) => {
                let (transport, child) = spawn(cmd)?;
                (transport.clone(), Some((transport, child)))
            }
        };
        let ep = Endpoint::new(self.dc(transport), StreamIdParity::Odd);
        let reader = ep.clone().run_with_status();
        let _monitor = monitor::start(self.monitor)?;
        eprintln!("grpc-dc-proxy(rust): ingress http2={address} -> grpc-dc server");
        let serving = async move {
            match tls {
                Some(tls) => {
                    tls.serve_http2_on_with_codec(listener, ep, self.http2_codec.clone())
                        .await
                }
                None => {
                    proxy::serve_http2_on_with_codec(listener, ep, self.http2_codec.clone()).await
                }
            }
        };
        drive(child, async move {
            tokio::select! {
                result = serving => result,
                // Report the transport failure without dumping trailers.
                cause = reader => Err(Status::new(
                    cause.code,
                    format!("grpc-dc server disconnected ({})", cause.message),
                )),
            }
        })
        .await
    }

    pub async fn dial(&self, dialer: &impl TcpDialer) -> Result<()> {
        let Mode::Dial { authority, tls } = &self.mode else {
            return Err(invalid("missing HTTP/2 target"));
        };
        let client = Arc::new(
            tokio::time::timeout(Duration::from_secs(20), async {
                match tls {
                    Some(tls) => tls.http2_on(dialer, authority).await,
                    None => H2ClientConn::connect_on(dialer, authority).await,
                }
            })
            .await??,
        );
        match &self.peer {
            Peer::Command(cmd) => {
                let (transport, child) = spawn(cmd)?;
                let _monitor = monitor::start(self.monitor)?;
                let forward = proxy::serve_dc_to_http2_conn_with_codec(
                    self.dc(transport.clone()),
                    client,
                    authority,
                    self.http2_codec.clone(),
                );
                drive(Some((transport, child)), forward).await
            }
            Peer::Direct(addr) => {
                let listener = Arc::new(direct_listener(addr.parse()?)?);
                let _monitor = monitor::start(self.monitor)?;
                eprintln!(
                    "grpc-dc-proxy(rust): dc-listen {addr} ({}) -> http2 {authority}",
                    listener.multiaddr()
                );
                loop {
                    let transport = self.dc(accept_direct_transport(listener.clone()).await?);
                    let codec = self.http2_codec.clone();
                    let authority = authority.clone();
                    let client = client.clone();
                    tokio::spawn(async move {
                        if let Err(e) = proxy::serve_dc_to_http2_conn_with_codec(
                            transport, client, &authority, codec,
                        )
                        .await
                        {
                            eprintln!("grpc-dc-proxy(rust): dc connection ended: {e}");
                        }
                    });
                }
            }
        }
    }
}

type StdioPeer = (
    Arc<StreamDc<tokio::process::ChildStdout, tokio::process::ChildStdin>>,
    Child,
);

fn spawn(cmd: &[String]) -> Result<StdioPeer> {
    let mut child = Command::new(&cmd[0])
        .args(&cmd[1..])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .kill_on_drop(true)
        .spawn()?;
    let transport = StreamDc::new(child.stdout.take().unwrap(), child.stdin.take().unwrap());
    Ok((Arc::new(transport), child))
}

async fn shutdown() -> std::io::Result<()> {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{signal, SignalKind};
        let mut term = signal(SignalKind::terminate())?;
        tokio::select! {
            _ = term.recv() => Ok(()),
            result = tokio::signal::ctrl_c() => result,
        }
    }
    #[cfg(not(unix))]
    tokio::signal::ctrl_c().await
}

// Some generated clients keep a stdin reader alive after their last RPC.
// Close the write side explicitly. Reap the child and preserve its
// exit status even when the parent requested a graceful shutdown.
async fn drive(
    child: Option<StdioPeer>,
    work: impl std::future::Future<Output = std::result::Result<(), Status>>,
) -> Result<()> {
    let Some((stdio, mut child)) = child else {
        return Ok(work.await?);
    };
    let exited = tokio::select! {
        result = work => {
            if let Err(error) = result {
                // Reap the child before the CLI drops its runtime. Keep the
                // original failure even if the child already exited.
                let _ = child.kill().await;
                return Err(error.into());
            }
            None
        },
        result = shutdown() => { result?; None },
        result = child.wait() => Some(result?),
    };
    let status = match exited {
        Some(status) => status,
        None => match tokio::time::timeout(Duration::from_secs(5), async {
            stdio.close_send().await?;
            Ok::<_, Box<dyn std::error::Error>>(child.wait().await?)
        })
        .await
        {
            Ok(result) => result?,
            Err(_) => {
                child.kill().await?;
                return Err(invalid("stdio peer did not exit after EOF"));
            }
        },
    };
    if !status.success() {
        return Err(format!("stdio peer exited with {status}").into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[tokio::test]
    async fn ingress_preserves_the_terminal_reader_status() {
        use grpc_dc::Code;
        // Keep the peer alive on stdin after closing stdout so we observe
        // the transport failure independently of the child exit code.
        for (prefix, code, message) in [
            ("", Code::Unavailable, "data channel closed"),
            (r"\000\000", Code::Unavailable, "truncated IPC frame"),
            ("text", Code::ResourceExhausted, "IPC frame too large"),
        ] {
            let peer = format!("printf '{prefix}'; exec 1>&-; read ignored");
            let args = [
                "--host",
                "127.0.0.1",
                "--http2",
                "0",
                "--",
                "sh",
                "-c",
                &peer,
            ];
            let options = Options::from_args(args.into_iter().map(String::from), None).unwrap();
            let error = tokio::time::timeout(Duration::from_secs(5), options.run_os())
                .await
                .expect("proxy did not observe EOF")
                .unwrap_err();
            let status = error
                .downcast_ref::<Status>()
                .expect("typed transport status");
            assert_eq!(status.code, code);
            assert!(status.message.contains(message), "{status}");
        }
    }

    #[test]
    fn tls_names_and_virtual_addresses_use_distinct_syntax() {
        for (authority, name) in [
            ("localhost:8443", "localhost"),
            ("127.0.0.1:443", "127.0.0.1"),
            ("[fd00:dc::a]:8443", "fd00:dc::a"),
        ] {
            assert_eq!(tls_host(authority), name);
        }
        let input = "--tcp-stack smoltcp --virtual-ip fd00:dc::1 --udp-bind 127.0.0.1:0 --udp-peer 127.0.0.1:9000 --http2-dial [fd00:dc::2]:8443 -- client";
        let parse = |s: &str| Options::from_args(s.split_whitespace().map(String::from), None);
        let link = parse(input).unwrap().virtual_link.unwrap();
        assert!(link.ip.is_ipv6() && link.bind.is_ipv4());
        assert!(parse(&input.replace("127.0.0.1:0", "[::1]:0")).is_err());
        assert!(parse(&input.replace("[fd00:dc::2]", "10.0.0.2")).is_err());
        assert!(parse(&input.replace("[fd00:dc::2]", "fd00:dc::2")).is_err());
    }

    #[test]
    fn reject_incomplete_or_conflicting_transport_options() {
        for args in [
            "--tls-cert",
            "--tls-key key",
            "--tls-cert chain --tls-key",
            "--dc-codec dcs1",
            "--http2-codec dcs1",
            "--dc-codec xx",
            "--dcs1-descriptor unused",
            "--http2-tls",
            "--http2-dial host:443 --tls-ca roots",
            "--http2-dial host:443 --tls-server-name example.com",
            "--http2-dial host:443 --http2-tls --insecure-skip-verify",
            "--udp-peer 127.0.0.1:3333",
            "--tcp-stack wrong",
            "--tcp-stack smoltcp",
            "--tcp-stack os --tcp-stack os",
            "--dc-listen 12345",
        ] {
            let input = format!("{args} -- example");
            assert!(
                Options::from_args(input.split_whitespace().map(String::from), None).is_err(),
                "{input}"
            );
        }
    }
}
