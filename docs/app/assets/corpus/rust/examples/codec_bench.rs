//! Compare dynamic codecs and the two strict bridge operations on identical
//! messages. Invoke via scripts/bench-codecs.sh to supply the corpus descriptor.
use grpc_dc::dcs1::Dcs1Schema;
use grpc_dc::dynamic::{decode_generic, encode_generic, parse_descriptor_set, FileModel};
use grpc_dc::structdc::{decode_struct, encode_struct};
use serde::Serialize;
use serde_json::{json, Value};
use std::alloc::{GlobalAlloc, Layout, System};
use std::hint::black_box;
use std::io::Write;
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering::Relaxed};
use std::time::Instant;

// Only tally during the dedicated allocation pass. Count realloc as a new
// request for its full size, not as the number of additional live bytes.
struct Allocator;
#[global_allocator]
static ALLOCATOR: Allocator = Allocator;
static COUNTING: AtomicBool = AtomicBool::new(false);
static CALLS: AtomicU64 = AtomicU64::new(0);
static BYTES: AtomicU64 = AtomicU64::new(0);
fn count(size: usize) {
    if COUNTING.load(Relaxed) {
        CALLS.fetch_add(1, Relaxed);
        BYTES.fetch_add(size as u64, Relaxed);
    }
}
unsafe impl GlobalAlloc for Allocator {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        count(layout.size());
        System.alloc(layout)
    }
    unsafe fn alloc_zeroed(&self, layout: Layout) -> *mut u8 {
        count(layout.size());
        System.alloc_zeroed(layout)
    }
    unsafe fn realloc(&self, ptr: *mut u8, layout: Layout, size: usize) -> *mut u8 {
        count(size);
        System.realloc(ptr, layout, size)
    }
    unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
        System.dealloc(ptr, layout)
    }
}

#[derive(Default, Clone, Copy)]
struct Thread {
    cpu_ns: u64,
    user_us: u64,
    system_us: u64,
    voluntary: i64,
    involuntary: i64,
    core: i32,
}

#[cfg(target_os = "linux")]
fn thread() -> Option<Thread> {
    let micros = |v: libc::timeval| v.tv_sec as u64 * 1_000_000 + v.tv_usec as u64;
    unsafe {
        let mut usage: libc::rusage = std::mem::zeroed();
        let mut ts: libc::timespec = std::mem::zeroed();
        assert_eq!(libc::getrusage(libc::RUSAGE_THREAD, &mut usage), 0);
        assert_eq!(
            libc::clock_gettime(libc::CLOCK_THREAD_CPUTIME_ID, &mut ts),
            0
        );
        Some(Thread {
            cpu_ns: ts.tv_sec as u64 * 1_000_000_000 + ts.tv_nsec as u64,
            user_us: micros(usage.ru_utime),
            system_us: micros(usage.ru_stime),
            voluntary: usage.ru_nvcsw as i64,
            involuntary: usage.ru_nivcsw as i64,
            core: libc::sched_getcpu(),
        })
    }
}
#[cfg(not(target_os = "linux"))]
fn thread() -> Option<Thread> {
    None
}

#[derive(Serialize)]
struct Sample {
    operations: u64,
    wall_ns: u64,
    cpu_ns: Option<u64>,
    thread: Option<Value>,
}

fn batch(op: &dyn Fn(), n: u64) -> Sample {
    let before = thread();
    let start = Instant::now();
    for _ in 0..n {
        op();
    }
    let wall_ns = start.elapsed().as_nanos() as u64;
    let after = thread();
    let pair = before.zip(after);
    Sample {
        operations: n,
        wall_ns,
        cpu_ns: pair.map(|(a, b)| b.cpu_ns - a.cpu_ns),
        thread: pair.map(|(a, b)| {
            json!({
                "user_us":b.user_us.saturating_sub(a.user_us),
                "system_us":b.system_us.saturating_sub(a.system_us),
                "voluntary_switches":b.voluntary-a.voluntary,
                "involuntary_switches":b.involuntary-a.involuntary,
                "start_cpu":a.core, "end_cpu":b.core
            })
        }),
    }
}

fn quantile(sorted: &[u64], p: usize) -> Option<u64> {
    if sorted.is_empty() {
        return None;
    }
    Some(sorted[(sorted.len() * p).div_ceil(100) - 1])
}

fn measure(ops: &[(&str, &dyn Fn())]) -> Value {
    // Warm up each operation, aiming for a minimum of 8 ms of thread time
    // per batch. Rotate and reverse the order to distribute host noise.
    let counts: Vec<_> = ops
        .iter()
        .map(|&(_, op)| {
            let mut n = 1;
            loop {
                let s = batch(op, n);
                if s.cpu_ns.unwrap_or(s.wall_ns) >= 8_000_000 || n >= 1 << 20 {
                    break n;
                }
                n *= 2;
            }
        })
        .collect();
    let mut runs: Vec<Vec<Sample>> = (0..ops.len()).map(|_| Vec::new()).collect();
    for offset in 0..ops.len().max(4) {
        for reverse in [false, true] {
            for i in 0..ops.len() {
                let pos = if reverse { ops.len() - i - 1 } else { i };
                let k = (pos + offset) % ops.len();
                runs[k].push(batch(ops[k].1, counts[k]));
            }
        }
    }
    let mut out = json!({});
    for (i, &(name, op)) in ops.iter().enumerate() {
        let samples = &runs[i];
        let mut cpu: Vec<_> = samples
            .iter()
            .filter_map(|s| s.cpu_ns.map(|v| v / s.operations))
            .collect();
        cpu.sort_unstable();
        let mut latency = Vec::with_capacity(2048);
        for _ in 0..2048 {
            let start = Instant::now();
            op();
            latency.push(start.elapsed().as_nanos() as u64);
        }
        latency.sort_unstable();
        CALLS.store(0, Relaxed);
        BYTES.store(0, Relaxed);
        COUNTING.store(true, Relaxed);
        for _ in 0..64 {
            op();
        }
        COUNTING.store(false, Relaxed);
        let wall: u64 = samples.iter().map(|s| s.wall_ns).sum();
        let on: Option<u64> = samples.iter().map(|s| s.cpu_ns).sum();
        out[name] = json!({
            "median_thread_ns_per_op":quantile(&cpu,50),
            "off_cpu_fraction":on.map(|v|wall.saturating_sub(v) as f64 / wall as f64),
            "wall_ns_per_op":{"p50":quantile(&latency,50),"p95":quantile(&latency,95),"p99":quantile(&latency,99)},
            "allocations_per_op":CALLS.load(Relaxed) as f64 /64.,
            "requested_bytes_per_op":BYTES.load(Relaxed) as f64 /64.,
            "batches":samples
        });
    }
    out
}

// protoc supplies an independent wire-size baseline (including proto3 packed
// integers). The dynamic encoder emits valid, unpacked repeated primitives.
fn reference(set: &str, message: &str, text: &str) -> Vec<u8> {
    let mut child = Command::new(std::env::var_os("PROTOC").unwrap_or_else(|| "protoc".into()))
        .arg(format!("--descriptor_set_in={set}"))
        .arg(format!("--encode={message}"))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    child
        .stdin
        .take()
        .unwrap()
        .write_all(text.as_bytes())
        .unwrap();
    let result = child.wait_with_output().unwrap();
    assert!(result.status.success());
    result.stdout
}

struct Bench {
    set: String,
    file: FileModel,
    schema: Dcs1Schema,
    check: bool,
}

impl Bench {
    fn fixture(&self, name: &str, message: &str, method: &str, text: &str) -> Value {
        let pb = reference(&self.set, message, text);
        let model = self.file.message(&format!(".{message}")).unwrap();
        let m = &*model;
        let f = &self.file;
        let msg = decode_generic(m, &pb, f).unwrap();
        let raw = encode_generic(m, &msg, f).unwrap();
        let dc = encode_struct(m, &msg, f).unwrap();
        assert_eq!(msg, decode_generic(m, &raw, f).unwrap(), "{name}");
        assert_eq!(msg, decode_struct(m, &dc, f).unwrap(), "{name}");
        assert_eq!(
            dc,
            self.schema.to_struct(method, true, &pb).unwrap(),
            "{name}"
        );
        assert_eq!(
            raw,
            self.schema.to_protobuf(method, true, &dc).unwrap(),
            "{name}"
        );
        let mut result = json!({
            "shape":name,"message":message,
            "body_bytes":{"protobuf_protoc":pb.len(),"protobuf_dynamic":raw.len(),"dcs1":dc.len()}
        });
        if !self.check {
            result["operations"] = measure(&[
                ("protobuf_encode", &|| {
                    black_box(encode_generic(m, &msg, f).unwrap());
                }),
                ("dcs1_encode", &|| {
                    black_box(encode_struct(m, &msg, f).unwrap());
                }),
                ("protobuf_decode", &|| {
                    black_box(decode_generic(m, &pb, f).unwrap());
                }),
                ("dcs1_decode", &|| {
                    black_box(decode_struct(m, &dc, f).unwrap());
                }),
                ("protobuf_to_dcs1", &|| {
                    black_box(self.schema.to_struct(method, true, &pb).unwrap());
                }),
                ("dcs1_to_protobuf", &|| {
                    black_box(self.schema.to_protobuf(method, true, &dc).unwrap());
                }),
            ]);
        }
        result
    }
}

// Consume the original buffers without IO or a second payload copy. Measure
// the full StreamDc write path through poll_write_vectored for both variants.
struct GatherSink;

impl tokio::io::AsyncWrite for GatherSink {
    fn is_write_vectored(&self) -> bool {
        true
    }
    fn poll_write(
        self: std::pin::Pin<&mut Self>,
        _: &mut std::task::Context<'_>,
        _: &[u8],
    ) -> std::task::Poll<std::io::Result<usize>> {
        panic!("expected vectored write")
    }
    fn poll_write_vectored(
        self: std::pin::Pin<&mut Self>,
        _: &mut std::task::Context<'_>,
        parts: &[std::io::IoSlice<'_>],
    ) -> std::task::Poll<std::io::Result<usize>> {
        std::task::Poll::Ready(Ok(black_box(parts).iter().map(|v| v.len()).sum()))
    }
    fn poll_flush(
        self: std::pin::Pin<&mut Self>,
        _: &mut std::task::Context<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        std::task::Poll::Ready(Ok(()))
    }
    fn poll_shutdown(
        self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        self.poll_flush(cx)
    }
}

fn framing(size: usize, check: bool) -> Value {
    use futures_util::FutureExt;
    use grpc_dc::{DcTransport, Frame, StreamDc};
    let frame = Frame::data(7, vec![0x43; size]);
    let contiguous = frame.encode().unwrap();
    let (head, body) = frame.clone().into_parts().unwrap();
    assert_eq!(contiguous, [&head[..], &body[..]].concat());
    let dc = StreamDc::new(tokio::io::empty(), GatherSink);
    let joined = || {
        dc.send(black_box(&frame).clone().encode().unwrap())
            .now_or_never()
            .unwrap()
            .unwrap();
    };
    let gather = || {
        dc.send_frame(black_box(&frame).clone())
            .now_or_never()
            .unwrap()
            .unwrap();
    };
    joined();
    gather();
    let mut result = json!({"payload_bytes":size, "stream_bytes":4+contiguous.len()});
    if !check {
        result["operations"] = measure(&[("contiguous", &joined), ("gather", &gather)]);
    }
    result
}

// A complete DATA and SACK exchange over the same established pair on
// each iteration. There are no sockets or timers in this benchmark.
#[cfg(feature = "webrtc")]
fn sctp_round_trip(size: usize, check: bool) -> Value {
    use dc_webrtc::sctp::{Association, Event, SendOptions};
    let mut client = Association::new_client(5000, 5000);
    let mut server = Association::new_server(5000, 5000);
    let mut packet = client.connect(0);
    for _ in 0..2 {
        let reply = server.handle_packet(&packet, 0).0.pop().unwrap();
        packet = client.handle_packet(&reply, 0).0.pop().unwrap_or_default();
    }
    assert!(client.is_established() && server.is_established());
    let peers = std::cell::RefCell::new((client, server));
    let message = vec![0x43; size];
    let bytes = std::cell::Cell::new(0);
    let exchange = || {
        let mut pair = peers.borrow_mut();
        let (sender, receiver) = &mut *pair;
        let mut batch = sender.send_data(0, 53, &message, SendOptions::default(), 1);
        let mut delivered = 0;
        let mut n = 0;
        while !batch.is_empty() {
            let mut next = Vec::new();
            for p in batch {
                n += p.len();
                let (acks, events) = receiver.handle_packet(&p, 1);
                for event in events {
                    if let Event::Data { payload, .. } = event {
                        assert_eq!(payload, message);
                        delivered += 1;
                    }
                }
                for ack in acks {
                    n += ack.len();
                    next.extend(sender.handle_packet(&ack, 1).0);
                }
            }
            batch = next;
        }
        assert_eq!(delivered, 1);
        bytes.set(n);
    };
    exchange();
    let mut result = json!({"payload_bytes": size, "sctp_bytes_including_acks": bytes.get()});
    if !check {
        result["operations"] = measure(&[("exchange", &exchange)]);
    }
    result
}

#[cfg(feature = "connect")]
#[path = "codec_bench/scatter.rs"]
mod scatter;

#[cfg(any(feature = "webrtc", feature = "connect"))]
fn standalone(name: &str, cases: impl FnOnce(bool) -> Value) {
    let check = std::env::args().nth(2).as_deref() == Some("--check");
    let report = json!({"version":1,"os":std::env::consts::OS,"arch":std::env::consts::ARCH,
        "check_only":check,"optimized":!cfg!(debug_assertions),
        "thread_accounting":thread().is_some(),(name):cases(check)});
    println!("{}", serde_json::to_string_pretty(&report).unwrap());
}

fn main() {
    #[cfg(feature = "connect")]
    if std::env::args().nth(1).as_deref() == Some("--scatter") {
        return standalone("scatter", scatter::cases);
    }
    #[cfg(feature = "webrtc")]
    if std::env::args().nth(1).as_deref() == Some("--sctp") {
        return standalone("sctp", |check| json!([7, 1024, 65536].map(|n|sctp_round_trip(n,check))));
    }
    let set = std::env::args()
        .nth(1)
        .expect("use scripts/bench-codecs.sh");
    let data = std::fs::read(&set).unwrap();
    let bench = Bench {
        set,
        file: parse_descriptor_set(&data).unwrap(),
        schema: Dcs1Schema::new(&data).unwrap(),
        check: std::env::args().nth(2).as_deref() == Some("--check"),
    };
    let outer =
        |name, text: &str| bench.fixture(name, "shapes.Outer", "/bench.Shapes/Mirror", text);
    let cases=[
        bench.fixture("tiny","echo.EchoRequest","/echo.Echo/Unary","message:'hello'"),
        outer("sparse","flag:true"),
        outer("numeric","hue:RED num:-290123 score:5.25 ratio:0.75 flag:true stamp:771116688452444 delta:-7313"),
        outer("small_ints",&(1..=256).map(|i|format!("nums:{} ",1+i%126)).collect::<String>()),
        outer("negative_ints",&(1..=256).map(|i|format!("nums:-{i} ")).collect::<String>()),
        outer("nested","inner{v:'primary' n:1} by_name{key:'a' value{v:'alpha' n:2}} names:['one','two'] inners{v:'other' n:9} by_id{key:3 value:'third'} s:'value'"),
        outer("blob_64k",&format!("blob:'{}'","b".repeat(65536))),
    ];
    println!(
        "{}",
        serde_json::to_string_pretty(&json!({
            "version":1,"os":std::env::consts::OS,"arch":std::env::consts::ARCH,
            "check_only":bench.check,"optimized":!cfg!(debug_assertions),
            "thread_accounting":thread().is_some(),"fixtures":cases,
            "stream_framing":([7, 1024, 65536].map(|n| framing(n, bench.check)))
        }))
        .unwrap()
    );
}
