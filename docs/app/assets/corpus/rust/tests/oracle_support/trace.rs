//! Shared observer for generated stubs over loopback and a real WebRTC proxy.
//! Keep span relationships, method names, durations, statuses and counters.
use std::sync::Mutex;
pub type Start = (String, String, String, String, String);
pub type End = (String, String, String, String, String, f64);

#[derive(Default)]
pub struct Recorder {
    pub starts: Mutex<Vec<Start>>,
    pub ends: Mutex<Vec<End>>,
    pub links: Mutex<Vec<(String, String, grpc_dc::http2::ProxyLinkStats)>>,
}

impl grpc_dc::status::Tracer for Recorder {
    fn on_proxy_link(
        &self,
        trace_id: &str,
        span_id: &str,
        snapshot: &dyn Fn() -> grpc_dc::http2::ProxyLinkStats,
    ) {
        let counters = snapshot();
        self.links
            .lock()
            .unwrap()
            .push((trace_id.into(), span_id.into(), counters));
    }

    fn on_start(
        &self,
        kind: &str,
        method: &str,
        trace_id: &str,
        span_id: &str,
        parent_span_id: &str,
    ) {
        self.starts.lock().unwrap().push((
            kind.into(),
            method.into(),
            trace_id.into(),
            span_id.into(),
            parent_span_id.into(),
        ));
    }
    fn on_end(
        &self,
        kind: &str,
        method: &str,
        trace_id: &str,
        span_id: &str,
        status: &str,
        duration_ms: f64,
    ) {
        self.ends.lock().unwrap().push((
            kind.into(),
            method.into(),
            trace_id.into(),
            span_id.into(),
            status.into(),
            duration_ms,
        ));
    }
}

impl Recorder {
    pub fn clear(&self) {
        self.starts.lock().unwrap().clear();
        self.ends.lock().unwrap().clear();
        self.links.lock().unwrap().clear();
    }
}
