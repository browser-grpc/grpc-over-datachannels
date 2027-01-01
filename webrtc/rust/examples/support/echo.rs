//! Shared file, serial and mux echo endpoint. Signaling stays in each host.
use dc_webrtc::endpoint::{DcEndpoint, EndpointEvent};
use dc_webrtc::peer::PeerConfig;
use std::io;
use std::net::{IpAddr, Ipv4Addr};
use std::time::Duration;

pub fn loopback_config() -> PeerConfig {
    PeerConfig {
        local_ips: vec![IpAddr::V4(Ipv4Addr::LOCALHOST)],
        ..Default::default()
    }
}

pub fn serve(
    endpoint: DcEndpoint,
    prefix: &[u8],
    idle: Duration,
    verbose: bool,
) -> io::Result<()> {
    let mut channels = std::collections::HashMap::new();
    while let Some(event) = endpoint.recv_event_timeout(idle) {
        match event {
            EndpointEvent::ChannelOpened { channel } => {
                if verbose {
                    eprintln!("CHANNEL_OPEN stream={}", channel.stream);
                }
                channels.insert(channel.stream, channel);
            }
            EndpointEvent::Message { stream, data, .. } => {
                if let Some(channel) = channels.get(&stream) {
                    let reply = if prefix.is_empty() {
                        data
                    } else {
                        [prefix, &data].concat()
                    };
                    channel.send_binary_owned(reply)?;
                }
            }
            EndpointEvent::ChannelClosed { stream } => {
                if verbose {
                    eprintln!("CHANNEL_CLOSED stream={stream}");
                }
                channels.remove(&stream);
            }
        }
    }
    Ok(())
}
