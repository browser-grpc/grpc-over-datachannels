// JS host adapter for the Rust bridge core (dc-bridge-wasm):
// the same surface createGrpcDcBridge (js/src/wasm_bridge.js)
// returns — unary / serverStream / clientStream / bidi by
// path, protobuf bytes in/out — implemented by the Rust
// runtime compiled to Wasm instead of the JS runtime.
// Generated Wasm facades bind to this object unchanged.
//
//   import init, { BridgeCore } from "./pkg/dc_bridge_wasm.js";
//   await init({module_or_path: wasmBytes});
//   const bridge = createRustGrpcDcBridge(dc, BridgeCore);
//
// dc is an RTCDataChannel-shaped message pipe (send +
// message events), or a js/src Channel (its endpoint's
// DataChannel is used). options carry {metadata, timeout}
// and, for streaming calls, {cancelAfter: n} — identical
// semantics to the JS bridge.
function bind(dc, Core) {
  const pipe = dc?.endpoint?.dataChannel ?? dc;
  if (!pipe || ["closed","closing"].includes(pipe.readyState) || pipe.ordered === false ||
      pipe.maxPacketLifeTime != null || pipe.maxRetransmits != null)
    throw new TypeError("Rust bridge requires an ordered, reliable channel");
  pipe.binaryType = "arraybuffer";
  let core, receive, closed = false, pending = 0;
  const remove = [];
  function listen(type, handler) {
    if (pipe.addEventListener) {
      pipe.addEventListener(type, handler);
      remove.push(() => pipe.removeEventListener?.(type, handler));
    } else {
      const key = "on" + type, previous = pipe[key];
      pipe[key] = handler;
      remove.push(() => { if (pipe[key] === handler) pipe[key] = previous; });
    }
  }
  function release() {
    if (closed && !pending && core) {
      core.free?.();
      core = undefined;
    }
  }
  function detach() {
    if (closed) return;
    closed = true;
    for (const off of remove.splice(0)) off();
    receive?.(null);
    receive = undefined;
    // Avoid freeing a borrowed wasm-bindgen object from its own callback.
    queueMicrotask(release);
  }
  function close() {
    if (closed) return;
    detach();
    pipe.close?.();
  }
  core = new Core({
    send(bytes) {
      if (closed) throw Error("Rust bridge closed");
      pipe.send(bytes);
    },
    setOnMessage(callback) {
      receive = callback;
      listen("message", event => {
        const data = event?.data ?? event;
        if (closed) return;
        if (!(data instanceof ArrayBuffer) && !ArrayBuffer.isView(data)) return close();
        const bytes = data instanceof ArrayBuffer ? new Uint8Array(data)
          : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
        if (receive(bytes) === false) {
          receive = undefined;
          close();
        }
      });
      listen("close", detach);
      listen("error", close);
    },
  });
  return {
    close,
    get core() {
      if (closed) throw Object.assign(Error("Rust bridge closed"), {code: 14});
      return core;
    },
    async run(invoke) {
      const target = this.core;
      pending++;
      try { return await invoke(target); }
      finally { pending--; release(); }
    },
  };
}

export function createRustGrpcDcBridge(dc, BridgeCore) {
  const wire = bind(dc, BridgeCore);
  return {
    close: wire.close,
    startCall: (...args) => wire.core.startCall(...args),
    unary: (path, payload, options) => wire.run(core =>
      core.unary(path, payload, options?.metadata, options?.timeout)),
    serverStream: (path, payload, onMessage, options) => wire.run(core =>
      core.server_stream(path, payload, onMessage, options?.metadata, options?.timeout, options?.cancelAfter ?? 0)),
    clientStream: (path, payloads, options) => wire.run(core =>
      core.client_stream(path, payloads, options?.metadata, options?.timeout)),
    bidi: (path, payloads, onMessage, options) => wire.run(core =>
      core.bidi(path, payloads, onMessage, options?.metadata, options?.timeout, options?.cancelAfter ?? 0)),
  };
}

// Server mirror: register JS handlers by path; the Rust
// runtime owns the wire. Handler shapes match the JS server
// bridge (js/src/wasm_bridge.js): unary (req, metaPairs) ->
// Promise<bytes>; serverStream (req, metaPairs, onMessage);
// clientStream (payloads, metaPairs) -> Promise<bytes>;
// bidi (payloads, metaPairs, onMessage). Failures thrown as
// {code, message} cross back as that status.
export function createRustGrpcDcServerBridge(dc, BridgeServer) {
  const wire = bind(dc, BridgeServer);
  return {
    close: wire.close,
    setStructCodec: enabled => wire.core.setStructCodec(enabled),
    registerUnary: (path, handler) => wire.core.registerUnary(path, handler),
    registerServerStream: (path, handler) =>
      wire.core.registerServerStream(path, handler),
    registerClientStream: (path, handler) =>
      wire.core.registerClientStream(path, handler),
    registerBidi: (path, handler) => wire.core.registerBidi(path, handler),
    registerClientStreamInc: (path, handler) =>
      wire.core.registerClientStreamInc(path, handler),
    registerBidiInc: (path, handler) => wire.core.registerBidiInc(path, handler),
    start: (serviceName) => wire.core.start(serviceName),
  };
}
