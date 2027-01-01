//! Wasm bridge over the REAL grpc_dc Rust runtime: the same
//! byte-level surface the generated Wasm facades call today
//! (js/src/wasm_bridge.js — unary/serverStream/clientStream/
//! bidi by path, protobuf bytes in/out), implemented by the
//! Rust runtime compiled to wasm32 instead of the JS runtime.
//! The only JS touchpoints are the DcTransport send/receive
//! pair (an RTCDataChannel or any message pipe), exactly as
//! in wasm/rust. Facades keep their JS-facing shape; the wire
//! changes owner underneath them.

mod dcs1;

use bytes::Bytes;
use futures_channel::mpsc;
use futures_util::{StreamExt, TryStreamExt};
use grpc_dc::endpoint::{ReceiveBudget, MAX_QUEUED_FRAMES, MAX_RECEIVE_BYTES};
use grpc_dc::{CallOptions, Channel, DcTransport, Metadata, Status};
use std::collections::HashMap;
use std::sync::Arc;
use tokio::sync::Mutex;
use wasm_bindgen::prelude::*;

/// JS-side transport hooks: the page hands us an object with
/// `send(Uint8Array)` and lets us register the inbound callback.
#[wasm_bindgen]
extern "C" {
    pub type JsTransport;

    #[wasm_bindgen(method, catch)]
    fn send(this: &JsTransport, data: &[u8]) -> Result<(), JsValue>;

    #[wasm_bindgen(method, js_name = setOnMessage)]
    fn set_on_message(this: &JsTransport, callback: &Closure<dyn FnMut(JsValue) -> bool>);

    type AbortController;

    #[wasm_bindgen(constructor)]
    fn new() -> AbortController;

    #[wasm_bindgen(method)]
    fn abort(this: &AbortController);
}

/// Single-threaded wasm32 only. The native channel's Send and Sync
/// transport bounds never move these JS handles between threads.
struct WasmTransport {
    js: JsTransport,
    inbox: Mutex<mpsc::Receiver<Bytes>>,
    terminal: Arc<std::sync::Mutex<Option<Status>>>,
    _callback: Closure<dyn FnMut(JsValue) -> bool>,
}

unsafe impl Send for WasmTransport {}
unsafe impl Sync for WasmTransport {}

fn exhausted() -> Status {
    Status::new(
        grpc_dc::Code::ResourceExhausted,
        "Wasm bridge queue limit exceeded",
    )
}

impl WasmTransport {
    fn bind(js: JsTransport) -> Arc<Self> {
        let (mut tx, inbox) = mpsc::channel(MAX_QUEUED_FRAMES - 1);
        let budget = ReceiveBudget::default();
        let terminal = Arc::new(std::sync::Mutex::new(None));
        let reason = terminal.clone();
        let callback = Closure::wrap(Box::new(move |data: JsValue| {
            if data.is_null() || data.is_undefined() {
                tx.close_channel();
                return false;
            }
            let view = view_of(&data);
            if view.length() as usize <= grpc_dc::codec::MAX_DATA_PAYLOAD + 9 {
                if let Ok(bytes) = budget.reserve(Bytes::from(view.to_vec())) {
                    if tx.try_send(bytes).is_ok() {
                        return true;
                    }
                }
            }
            *reason.lock().unwrap() = Some(exhausted());
            tx.close_channel();
            false
        }) as Box<dyn FnMut(JsValue) -> bool>);
        js.set_on_message(&callback);
        Arc::new(Self {
            js,
            inbox: Mutex::new(inbox),
            terminal,
            _callback: callback,
        })
    }
}

#[grpc_dc::async_trait]
impl DcTransport for WasmTransport {
    async fn send(&self, msg: Bytes) -> Result<(), Status> {
        self.js
            .send(&msg)
            .map_err(|_| Status::unavailable("data channel send failed"))
    }

    async fn next(&self) -> Option<Result<Bytes, Status>> {
        let mut inbox = self.inbox.lock().await;
        let data = inbox.next().await;
        if let Some(error) = self.terminal.lock().unwrap().take() {
            return Some(Err(error));
        }
        data.map(Ok)
    }
}

fn status_error(status: &Status) -> JsValue {
    let obj = js_sys::Object::new();
    let _ = js_sys::Reflect::set(
        &obj,
        &JsValue::from_str("code"),
        &JsValue::from_f64(status.code as i32 as f64),
    );
    let _ = js_sys::Reflect::set(
        &obj,
        &JsValue::from_str("message"),
        &JsValue::from_str(&status.message),
    );
    obj.into()
}

fn options_of(metadata: JsValue, timeout_ms: JsValue) -> CallOptions {
    let mut md: Metadata = HashMap::new();
    if metadata.is_object() {
        let obj = js_sys::Object::from(metadata);
        for entry in js_sys::Object::entries(&obj).iter() {
            let pair = js_sys::Array::from(&entry);
            if pair.length() == 2 {
                md.insert(
                    pair.get(0).as_string().unwrap_or_default(),
                    pair.get(1).as_string().unwrap_or_default(),
                );
            }
        }
    }
    let timeout = if timeout_ms.is_undefined() || timeout_ms.is_null() {
        None
    } else {
        timeout_ms
            .as_f64()
            .map(|ms| std::time::Duration::from_millis(ms as u64))
    };
    CallOptions {
        metadata: md,
        timeout,
        ..Default::default()
    }
}

fn payloads_of(list: JsValue) -> Vec<Vec<u8>> {
    let arr = js_sys::Array::from(&list);
    let mut out = Vec::with_capacity(arr.length() as usize);
    for item in arr.iter() {
        out.push(js_sys::Uint8Array::from(item).to_vec());
    }
    out
}

fn emit(on_message: &js_sys::Function, payload: &[u8]) {
    let view = js_sys::Uint8Array::from(payload);
    let _ = on_message.call1(&JsValue::NULL, &view.into());
}

// ---------------------------------------------------------------------
// Server bridge: JS handlers by path, Rust runtime owns the
// wire — the mirror of js/src/wasm_bridge.js's server bridge
// (registerUnary / registerServerStream / registerClientStream
// / registerBidi / start). Method handler futures capture JS
// values (!Send); wasm32 is single-threaded, so SendFuture
// records that they never cross a thread boundary.

struct SendFuture<F>(F);
unsafe impl<F> Send for SendFuture<F> {}
impl<F: std::future::Future> std::future::Future for SendFuture<F> {
    type Output = F::Output;
    fn poll(
        self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<F::Output> {
        unsafe { self.map_unchecked_mut(|s| &mut s.0) }.poll(cx)
    }
}

struct JsHandler(js_sys::Function);
unsafe impl Send for JsHandler {}
unsafe impl Sync for JsHandler {}

fn js_status(err: JsValue) -> Status {
    let code = js_sys::Reflect::get(&err, &JsValue::from_str("code"))
        .ok()
        .and_then(|v| v.as_f64())
        .map(|n| grpc_dc::Code::from_u32(n as u32).unwrap_or(grpc_dc::Code::Unknown))
        .unwrap_or(grpc_dc::Code::Internal);
    let message = js_sys::Reflect::get(&err, &JsValue::from_str("message"))
        .ok()
        .and_then(|v| v.as_string())
        .unwrap_or_else(|| format!("{err:?}"));
    Status::new(code, message)
}

async fn await_js(value: JsValue) -> Result<JsValue, Status> {
    wasm_bindgen_futures::JsFuture::from(js_sys::Promise::resolve(&value))
        .await
        .map_err(js_status)
}

fn meta_pairs(metadata: &Metadata) -> js_sys::Array {
    let out = js_sys::Array::new();
    for (k, v) in metadata.iter() {
        out.push(&JsValue::from_str(k));
        out.push(&JsValue::from_str(v));
    }
    out
}

fn view_of(value: &JsValue) -> js_sys::Uint8Array {
    value
        .dyn_ref::<js_sys::Uint8Array>()
        .cloned()
        .unwrap_or_else(|| js_sys::Uint8Array::new(value))
}

fn bytes_arg(payload: &[u8]) -> JsValue {
    js_sys::Uint8Array::from(payload).into()
}

use grpc_dc::server::{MethodHandler, ServerCall};
use grpc_dc::{Endpoint, MethodKind, StreamIdParity};

// Keep callbacks alive exactly as long as the handler. No leaked strings,
// forgotten Rust closures or detached sends after trailers.
type Next = Closure<dyn FnMut() -> js_sys::Promise>;
fn request_source(requests: grpc_dc::RequestStream<Bytes>) -> Result<(JsValue, Next), Status> {
    let stream = std::rc::Rc::new(Mutex::new(requests));
    let next = Closure::wrap(Box::new(move || {
        let stream = stream.clone();
        wasm_bindgen_futures::future_to_promise(async move {
            let mut stream = stream.lock().await;
            match stream.next().await {
                Some(Ok(bytes)) => Ok(bytes_arg(&bytes)),
                Some(Err(status)) => Err(status_error(&status)),
                None => Ok(JsValue::NULL),
            }
        })
    }) as Box<dyn FnMut() -> js_sys::Promise>);
    let source = js_sys::Object::new();
    js_sys::Reflect::set(&source, &"next".into(), next.as_ref()).map_err(js_status)?;
    Ok((source.into(), next))
}

// Inform JS even when the endpoint drops an idle Rust future on peer reset.
struct HandlerGuard {
    controller: AbortController,
    finished: bool,
}
impl Drop for HandlerGuard {
    fn drop(&mut self) {
        if !self.finished {
            self.controller.abort();
        }
    }
}
impl HandlerGuard {
    fn metadata(&self, name: &str) -> Metadata {
        let value =
            js_sys::Reflect::get(&self.controller, &name.into()).unwrap_or(JsValue::UNDEFINED);
        options_of(value, JsValue::UNDEFINED).metadata
    }
}

fn make_handler(kind: MethodKind, inc: bool, handler: js_sys::Function) -> MethodHandler {
    let handler = Arc::new(JsHandler(handler));
    Arc::new(move |call: ServerCall| {
        let handler = handler.clone();
        let fut = SendFuture(async move {
            let ServerCall {
                ctx,
                mut requests,
                sink,
            } = call;
            let meta = meta_pairs(&ctx.metadata);
            let mut guard = HandlerGuard {
                controller: AbortController::new(),
                finished: false,
            };
            let _next;
            let data = if inc {
                let (source, next) = request_source(requests)?;
                _next = next;
                source
            } else if matches!(
                kind,
                MethodKind::ClientStreaming | MethodKind::BidiStreaming
            ) {
                let list = js_sys::Array::new();
                let mut size = 0;
                while let Some(item) = requests.next().await {
                    let bytes = item?;
                    if bytes.len() > MAX_RECEIVE_BYTES - size
                        || list.length() as usize >= MAX_QUEUED_FRAMES
                    {
                        return Err(exhausted());
                    }
                    size += bytes.len();
                    list.push(&bytes_arg(&bytes));
                }
                list.into()
            } else {
                let request = requests
                    .next()
                    .await
                    .transpose()?
                    .ok_or_else(|| Status::invalid_argument("missing request"))?;
                bytes_arg(&request)
            };
            if matches!(kind, MethodKind::Unary | MethodKind::ClientStreaming) {
                let promise = handler
                    .0
                    .call3(&JsValue::NULL, &data, &meta, &guard.controller)
                    .map_err(js_status)?;
                let result = await_js(promise).await;
                ctx.set_headers(guard.metadata("headers"));
                ctx.set_trailers(guard.metadata("trailers"));
                guard.finished = true;
                return sink.send(view_of(&result?).to_vec()).await;
            }

            // Legacy facades can emit synchronously. Drain their bounded
            // output in this task, in order, before committing trailers.
            let (mut tx, mut rx) = mpsc::channel(MAX_QUEUED_FRAMES - 1);
            let budget = ReceiveBudget::default();
            let emit = Closure::wrap(Box::new(move |data: JsValue| -> Result<(), JsValue> {
                let bytes = view_of(&data);
                if bytes.length() as usize > grpc_dc::codec::MAX_DATA_PAYLOAD {
                    return Err(status_error(&exhausted()));
                }
                let payload = budget
                    .reserve(Bytes::from(bytes.to_vec()))
                    .map_err(|s| status_error(&s))?;
                tx.try_send(payload).map_err(|_| status_error(&exhausted()))
            })
                as Box<dyn FnMut(JsValue) -> Result<(), JsValue>>);
            let args = js_sys::Array::of4(&data, &meta, emit.as_ref(), &guard.controller);
            let promise = handler.0.apply(&JsValue::NULL, &args).map_err(js_status)?;
            let mut done = Box::pin(await_js(promise));
            let mut headers_sent = false;
            let result = loop {
                use futures_util::future::{select, Either};
                match select(&mut done, rx.next()).await {
                    Either::Left((result, _)) => break result,
                    Either::Right((Some(bytes), _)) => {
                        if !headers_sent {
                            ctx.set_headers(guard.metadata("headers"));
                            headers_sent = true;
                        }
                        sink.send(bytes.to_vec()).await?;
                    }
                    Either::Right((None, _)) => break done.await,
                }
            };
            drop(emit);
            if !headers_sent {
                ctx.set_headers(guard.metadata("headers"));
            }
            ctx.set_trailers(guard.metadata("trailers"));
            guard.finished = true;
            while let Some(bytes) = rx.next().await {
                sink.send(bytes.to_vec()).await?;
            }
            result.map(|_| ())
        });
        Box::pin(fut) as grpc_dc::BoxFuture<'static, Result<(), Status>>
    })
}

/// One service endpoint per message pipe.
#[wasm_bindgen]
pub struct BridgeServer {
    transport: Arc<WasmTransport>,
    handlers: Vec<(String, MethodKind, bool, js_sys::Function)>,
    started: bool,
    struct_codec: bool,
}

#[wasm_bindgen]
impl BridgeServer {
    #[wasm_bindgen(constructor)]
    pub fn new(transport: JsTransport) -> BridgeServer {
        BridgeServer {
            transport: WasmTransport::bind(transport),
            handlers: Vec::new(),
            started: false,
            struct_codec: false,
        }
    }

    #[wasm_bindgen(js_name = setStructCodec)]
    pub fn set_struct_codec(&mut self, enabled: bool) {
        self.struct_codec = enabled;
    }

    #[wasm_bindgen(js_name = registerUnary)]
    pub fn register_unary(&mut self, path: String, handler: js_sys::Function) {
        self.handlers
            .push((path, MethodKind::Unary, false, handler));
    }

    #[wasm_bindgen(js_name = registerServerStream)]
    pub fn register_server_stream(&mut self, path: String, handler: js_sys::Function) {
        self.handlers
            .push((path, MethodKind::ServerStreaming, false, handler));
    }

    #[wasm_bindgen(js_name = registerClientStream)]
    pub fn register_client_stream(&mut self, path: String, handler: js_sys::Function) {
        self.handlers
            .push((path, MethodKind::ClientStreaming, false, handler));
    }

    #[wasm_bindgen(js_name = registerBidi)]
    pub fn register_bidi(&mut self, path: String, handler: js_sys::Function) {
        self.handlers
            .push((path, MethodKind::BidiStreaming, false, handler));
    }

    #[wasm_bindgen(js_name = registerClientStreamInc)]
    pub fn register_client_stream_inc(&mut self, path: String, handler: js_sys::Function) {
        self.handlers
            .push((path, MethodKind::ClientStreaming, true, handler));
    }

    #[wasm_bindgen(js_name = registerBidiInc)]
    pub fn register_bidi_inc(&mut self, path: String, handler: js_sys::Function) {
        self.handlers
            .push((path, MethodKind::BidiStreaming, true, handler));
    }

    /// The endpoint stores owned paths. Each service definition can be
    /// discarded when its channel closes, even for runtime-loaded schemas.
    pub fn start(&mut self, _service_name: Option<String>) {
        if self.started {
            return;
        }
        self.started = true;
        let ep = Endpoint::new(self.transport.clone(), StreamIdParity::Even);
        ep.set_struct_codec(self.struct_codec);
        for (path, kind, inc, handler) in std::mem::take(&mut self.handlers) {
            let path = path.trim_start_matches('/');
            let full = if path.contains('/') {
                format!("/{path}")
            } else {
                format!("/grpc-dc-bridge/{path}")
            };
            ep.register_handler(full, make_handler(kind, inc, handler));
        }
        wasm_bindgen_futures::spawn_local(ep.run());
    }
}

// A typed client hands the Rust channel either a single Uint8Array or a
// function returning the next request. Read one message per poll so bidi
// calls can consume a reply before sending the next request.
struct Reader {
    next: js_sys::Function,
    failed: tokio::sync::oneshot::Sender<Status>,
}
// The bridge is only used in a single-threaded wasm32 instance.
unsafe impl Send for Reader {}

fn read_requests(reader: Reader) -> impl futures_util::Stream<Item = Vec<u8>> + Send {
    futures_util::stream::unfold(reader, |reader| {
        SendFuture(async move {
            let result = match reader.next.call0(&JsValue::NULL) {
                Ok(value) => await_js(value).await,
                Err(e) => Err(js_status(e)),
            };
            match result {
                Ok(v) if v.is_null() => None,
                Ok(v) => Some((view_of(&v).to_vec(), reader)),
                Err(error) => {
                    // Do not turn a failed input iterator into a successful
                    // half-close. Dropping the call also stops this pump.
                    let _ = reader.failed.send(error);
                    std::future::pending().await
                }
            }
        })
    })
}

fn notify(callback: &js_sys::Function, event: &str, value: JsValue) -> Result<JsValue, Status> {
    callback
        .call2(&JsValue::NULL, &event.into(), &value)
        .map_err(js_status)
}

async fn invoke(
    channel: Channel,
    path: String,
    request: JsValue,
    streaming: bool,
    callback: js_sys::Function,
    options: CallOptions,
) -> Result<(), Status> {
    use futures_util::future::{select, Either};
    let initial: grpc_dc::channel::SharedMetaSink = Default::default();
    let trailing: grpc_dc::channel::SharedMetaSink = Default::default();
    let options = options
        .capture_headers(initial.clone())
        .capture_trailers(trailing.clone());
    let mut headers_sent = false;
    let mut send_headers = || -> Result<(), Status> {
        if !headers_sent {
            let md = meta_pairs(&initial.lock().unwrap());
            notify(&callback, "headers", md.into())?;
            headers_sent = true;
        }
        Ok(())
    };
    let (failed, failure) = tokio::sync::oneshot::channel();
    let run = Box::pin(async {
        let responses: grpc_dc::ResponseStream<Vec<u8>> = if request.is_function() {
            let input = read_requests(Reader {
                next: request.unchecked_into(),
                failed,
            });
            if streaming {
                channel.bidi_with_options(&path, input, options).await?
            } else {
                let reply = channel
                    .client_stream_with_options::<Vec<u8>, Vec<u8>, _>(&path, input, options)
                    .await?;
                Box::pin(futures_util::stream::iter([Ok(reply)]))
            }
        } else {
            let bytes = view_of(&request).to_vec();
            if streaming {
                channel
                    .server_stream_with_options(&path, bytes, options)
                    .await?
            } else {
                let reply = channel
                    .unary_with_options::<Vec<u8>, Vec<u8>>(&path, bytes, options)
                    .await?;
                Box::pin(futures_util::stream::iter([Ok(reply)]))
            }
        };
        let mut responses = responses;
        while let Some(reply) = responses.try_next().await? {
            send_headers()?;
            let delivery = notify(&callback, "data", bytes_arg(&reply))?;
            if !delivery.is_undefined() {
                await_js(delivery).await?;
            }
        }
        Ok(())
    });
    let result = match select(failure, run).await {
        Either::Left((Ok(error), _)) => Err(error),
        Either::Left((Err(_), run)) => run.await,
        Either::Right((result, _)) => result,
    };
    if result.is_ok() || !initial.lock().unwrap().is_empty() {
        send_headers()?;
    }
    let md = meta_pairs(&trailing.lock().unwrap());
    notify(&callback, "trailers", md.into())?;
    result
}

/// Per-call cancellation drops only this Rust future. It does not close
/// the transport, so unrelated calls on a shared DataChannel continue.
#[wasm_bindgen]
pub struct BridgeCall {
    stop: Option<tokio::sync::oneshot::Sender<()>>,
    done: js_sys::Promise,
}
#[wasm_bindgen]
impl BridgeCall {
    pub fn result(&self) -> js_sys::Promise {
        self.done.clone()
    }
    pub fn cancel(&mut self) {
        if let Some(stop) = self.stop.take() {
            let _ = stop.send(());
        }
    }
}

/// The bridge object: one Rust-runtime Channel over one JS
/// transport. Method shapes mirror js/src/wasm_bridge.js.
#[wasm_bindgen]
pub struct BridgeCore {
    channel: Channel,
}

#[wasm_bindgen]
impl BridgeCore {
    #[wasm_bindgen(constructor)]
    pub fn new(transport: JsTransport) -> BridgeCore {
        BridgeCore {
            channel: Channel::new(WasmTransport::bind(transport)),
        }
    }

    #[wasm_bindgen(js_name = startCall)]
    pub fn start_call(
        &self,
        path: String,
        request: JsValue,
        streaming: bool,
        callback: js_sys::Function,
        metadata: JsValue,
        timeout_ms: JsValue,
    ) -> BridgeCall {
        let channel = self.channel.clone();
        let options = options_of(metadata, timeout_ms);
        let (stop, stopped) = tokio::sync::oneshot::channel();
        let done = wasm_bindgen_futures::future_to_promise(async move {
            use futures_util::future::{select, Either};
            let run = Box::pin(invoke(channel, path, request, streaming, callback, options));
            let result = match select(stopped, run).await {
                Either::Left(_) => Err(Status::cancelled("call cancelled")),
                Either::Right((result, _)) => result,
            };
            result
                .map(|_| JsValue::UNDEFINED)
                .map_err(|status| status_error(&status))
        });
        BridgeCall {
            stop: Some(stop),
            done,
        }
    }

    /// unary(path, payload, metadata?, timeoutMs?) -> Promise<Uint8Array>
    pub async fn unary(
        &self,
        path: String,
        payload: Vec<u8>,
        metadata: JsValue,
        timeout_ms: JsValue,
    ) -> Result<Vec<u8>, JsValue> {
        self.channel
            .unary_with_options::<Vec<u8>, Vec<u8>>(
                &path,
                payload,
                options_of(metadata, timeout_ms),
            )
            .await
            .map_err(|s| status_error(&s))
    }

    /// serverStream(path, payload, onMessage, metadata?,
    /// timeoutMs?, cancelAfter?) -> Promise<void>.
    /// cancelAfter > 0 stops after that many responses (the
    /// stream is dropped, tearing the call down) and resolves.
    pub async fn server_stream(
        &self,
        path: String,
        payload: Vec<u8>,
        on_message: js_sys::Function,
        metadata: JsValue,
        timeout_ms: JsValue,
        cancel_after: u32,
    ) -> Result<(), JsValue> {
        let mut stream = self
            .channel
            .server_stream_with_options::<Vec<u8>, Vec<u8>>(
                &path,
                payload,
                options_of(metadata, timeout_ms),
            )
            .await
            .map_err(|s| status_error(&s))?;
        let mut seen = 0u32;
        while let Some(item) = stream.next().await {
            match item {
                Ok(resp) => {
                    emit(&on_message, &resp);
                    seen += 1;
                    if cancel_after > 0 && seen >= cancel_after {
                        break;
                    }
                }
                Err(s) => return Err(status_error(&s)),
            }
        }
        Ok(())
    }

    /// clientStream(path, payloads, metadata?, timeoutMs?) -> Promise<Uint8Array>
    pub async fn client_stream(
        &self,
        path: String,
        payloads: JsValue,
        metadata: JsValue,
        timeout_ms: JsValue,
    ) -> Result<Vec<u8>, JsValue> {
        let reqs = futures_util::stream::iter(payloads_of(payloads));
        self.channel
            .client_stream_with_options::<Vec<u8>, Vec<u8>, _>(
                &path,
                reqs,
                options_of(metadata, timeout_ms),
            )
            .await
            .map_err(|s| status_error(&s))
    }

    /// bidi(path, payloads, onMessage, metadata?,
    /// timeoutMs?, cancelAfter?) -> Promise<void>
    pub async fn bidi(
        &self,
        path: String,
        payloads: JsValue,
        on_message: js_sys::Function,
        metadata: JsValue,
        timeout_ms: JsValue,
        cancel_after: u32,
    ) -> Result<(), JsValue> {
        let reqs = futures_util::stream::iter(payloads_of(payloads));
        let mut stream = self
            .channel
            .bidi_with_options::<Vec<u8>, Vec<u8>, _>(&path, reqs, options_of(metadata, timeout_ms))
            .await
            .map_err(|s| status_error(&s))?;
        let mut seen = 0u32;
        while let Some(item) = stream.try_next().await.map_err(|s| status_error(&s))? {
            emit(&on_message, &item);
            seen += 1;
            if cancel_after > 0 && seen >= cancel_after {
                break;
            }
        }
        Ok(())
    }
}
