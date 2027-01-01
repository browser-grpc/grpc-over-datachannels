//! Opt-in adapter to grpc-dc-monitor. Keep stdout and its backpressure off
//! the RPC executor. Only sampled proxy spans are eligible for telemetry.
use grpc_dc::{
    http2::ProxyLinkStats,
    status::{self, Tracer},
};
use std::{
    collections::HashMap,
    io::{self, Write},
    sync::{mpsc, Arc, Mutex},
    time::Duration,
};
use tokio::sync::mpsc::{self as queue, OwnedPermit};

type Event = Option<String>; // None ends the writer after all queued records.

struct Pending {
    finish: OwnedPermit<Event>,
    parent: String,
    sample: Option<ProxyLinkStats>,
}

struct Monitor {
    events: queue::Sender<Event>,
    pending: Mutex<HashMap<String, Pending>>,
}

fn valid_method(method: &str) -> bool {
    let Some((service, rpc)) = method.strip_prefix('/').and_then(|s| s.split_once('/')) else {
        return false;
    };
    let ident = |ch: u8| ch.is_ascii_alphanumeric() || ch == b'_';
    method.len() <= 192
        && !service.is_empty()
        && !rpc.is_empty()
        && service.bytes().all(|ch| ident(ch) || ch == b'.')
        && rpc.bytes().all(ident)
}

impl Tracer for Monitor {
    fn on_start(&self, kind: &str, method: &str, _: &str, id: &str, parent: &str) {
        if kind != "proxy" || !valid_method(method) {
            return;
        }
        // Reserve space for the end before emitting the start. On overload
        // omit whole spans so the monitor never accumulates orphan RPCs.
        let Ok(finish) = self.events.clone().try_reserve_owned() else {
            return;
        };
        let mut pending = self.pending.lock().unwrap();
        if !pending.contains_key(id)
            && self
                .events
                .try_send(Some(format!("begin {id} {method}")))
                .is_ok()
        {
            pending.insert(
                id.into(),
                Pending {
                    finish,
                    parent: parent.into(),
                    sample: None,
                },
            );
        }
    }

    fn on_proxy_link(&self, _: &str, id: &str, snapshot: &dyn Fn() -> ProxyLinkStats) {
        if !self.pending.lock().unwrap().contains_key(id) {
            return;
        }
        // No lock held across a transport callback.
        let sample = snapshot();
        if let Some(pending) = self.pending.lock().unwrap().get_mut(id) {
            pending.sample = Some(sample);
        }
    }

    fn on_end(&self, kind: &str, _: &str, trace: &str, id: &str, status: &str, _: f64) {
        if kind != "proxy" {
            return;
        }
        let Some(pending) = self.pending.lock().unwrap().remove(id) else {
            return;
        };
        // IDs and status are produced by the runtime. Do not pass headers,
        // addresses, error details, payloads or credentials to the writer.
        let mut line = format!("end {id} {status} {trace} {id}");
        if !pending.parent.is_empty() {
            line.push(' ');
            line.push_str(&pending.parent);
        }
        if let Some(sample) = pending.sample {
            line.push('\n');
            line.push_str(&sample.monitor_line());
        }
        pending.finish.send(Some(line));
    }
}

pub struct Guard {
    stop: Option<OwnedPermit<Event>>,
    done: mpsc::Receiver<()>,
}

impl Drop for Guard {
    fn drop(&mut self) {
        status::set_tracer(None);
        if let Some(stop) = self.stop.take() {
            stop.send(None);
        }
        // Flush on normal child exit. A stalled monitor cannot hold a
        // process open indefinitely.
        let _ = self.done.recv_timeout(Duration::from_millis(250));
    }
}

fn write_events(mut rx: queue::Receiver<Event>, mut out: impl Write) -> io::Result<()> {
    writeln!(out, "ready 1")?;
    while let Some(Some(line)) = rx.blocking_recv() {
        writeln!(out, "{line}")?;
    }
    writeln!(out, "ready 0")
}

pub fn start(enabled: bool) -> io::Result<Option<Guard>> {
    if !enabled {
        return Ok(None);
    }
    let (events, rx) = queue::channel(4096);
    let stop = events
        .clone()
        .try_reserve_owned()
        .expect("new monitor queue");
    let (done, wait) = mpsc::sync_channel(1);
    std::thread::Builder::new()
        .name("grpc-dc-monitor".into())
        .spawn(move || {
            let _ = write_events(rx, io::stdout());
            let _ = done.send(());
        })?;
    status::set_tracer(Some(Arc::new(Monitor {
        events,
        pending: Mutex::default(),
    })));
    Ok(Some(Guard {
        stop: Some(stop),
        done: wait,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn queue_pressure_drops_complete_spans() {
        let (events, mut rx) = queue::channel(2);
        let m = Monitor {
            events,
            pending: Mutex::default(),
        };
        let path = "/echo.Echo/Unary";
        m.on_start("server", path, "t", "s", "");
        m.on_start("proxy", "/echo.Echo/Unary\nready 0", "t", "x", "");
        m.on_start("proxy", path, "t", "a", "p");
        m.on_start("proxy", path, "t", "b", "");
        m.on_proxy_link("t", "b", &|| panic!("dropped span must not read counters"));
        m.on_end("proxy", path, "t", "b", "OK", 1.0);
        m.on_proxy_link("t", "a", &ProxyLinkStats::default);
        m.on_end("proxy", path, "t", "a", "CANCELLED", 2.0);
        assert!(m.pending.lock().unwrap().is_empty());
        assert_eq!(rx.try_recv().unwrap().unwrap(), "begin a /echo.Echo/Unary");
        assert_eq!(
            rx.try_recv().unwrap().unwrap(),
            "end a CANCELLED t a p\nlink 1 - - 0,0,0,0,0,0,0,0,0,0,0,0"
        );
        assert!(rx.try_recv().is_err());
    }

    #[test]
    fn only_method_paths_fit_the_line_protocol() {
        for path in ["/svc/M", "/echo.v1_Echo/Unary_2"] {
            assert!(valid_method(path));
        }
        for path in [
            "",
            "/",
            "/svc",
            "svc/m",
            "//m",
            "/a/",
            "/svc/m/extra",
            "/svc/m?key",
            "/a/b c",
        ] {
            assert!(!valid_method(path));
        }
        assert!(!valid_method(&format!("/svc/{}", "x".repeat(188))));
    }
}
