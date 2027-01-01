import { sendServerReady } from "../js/src/setup.js";

// The demo parent signals the offerer after the service is attached.
// Keep the marker outside both the gRPC frames and the Connect adapter.
export function rpcDataChannel(pc, label) {
  const dc = pc.createDataChannel(label);
  if (new URLSearchParams(location.search).get("role") === "server") {
    window.__sendReady = () => sendServerReady(dc);
  }
  return dc;
}

// The existing worker and facade examples only see their usual message API.
// Conversion to Connect is inside the browser, before SCTP.
export async function connectChannel(pc) {
  const params = new URLSearchParams(location.search);
  if (params.get("transport") !== "http") return rpcDataChannel(pc, "connect");
  const {httpDataChannel} = await import("./connect_http_gen/connect-web.js");
  const schema = await fetch("./connect_http_gen/echo.bin");
  if (!schema.ok) throw Error("missing descriptor set");
  const descriptor = new Uint8Array(await schema.arrayBuffer());
  if (params.get("codec") !== "dcs1") return httpDataChannel(descriptor,params.get("backend"));
  const {loadDcs1Schema} = await import("../js/src/rust_backend.js");
  const codec = await loadDcs1Schema(new URL("./dc_bridge_gen/",import.meta.url),descriptor);
  try {
    const channel = httpDataChannel(descriptor,params.get("backend"),"connect",codec);
    channel.addEventListener("close",() => codec.free());
    return channel;
  } catch (error) {
    codec.free();
    throw error;
  }
}

// The Rust SDK calls the codecs directly. Its test binary exposes counts
// from those implementations. Keep the normal demo module uninstrumented.
export async function loadRustEcho() {
  const linked = new URLSearchParams(location.search).get("sdk") === "rust";
  const module = linked
    ? await import("./linked_gen/wasm_rust_gen/grpc_dc_wasm_rust.js")
    : await import("./wasm_rust_gen/grpc_dc_wasm_rust.js");
  await module.default();
  if (linked) Object.defineProperty(window, "__sdkTraffic", {get: module.sdkControls});
  return module;
}

export async function echoChannel(pc, client) {
  const params = new URLSearchParams(location.search);
  if (params.get("sdk") === "rust" && ["js", "go", "scala", "dart"].includes(params.get("lang"))) {
    const {installLinkedControl} = await import("./linked-control.mjs");
    await installLinkedControl();
  }
  if (params.get("session") !== "rust") return codecChannel(pc, client, params);
  const {adaptRpcSession, loadRpcSession, SessionOp} = await import("../js/src/rust_backend.js");
  const core = await loadRpcSession(new URL("./dc_connect_gen/", import.meta.url), !client);
  try {
    // Exercise the real Wasm protobuf reader after optional DCS1 conversion.
    for (const guard of [SessionOp.PbGuard, SessionOp.ControlGuard]) {
      if (core.step(guard, 0, 1).code !== 0) throw Error("Rust RPC validation unavailable");
    }
    const stats = window.__sessionTraffic = {sent:0, received:0};
    // Count only frames the core actually admitted in this browser.
    return adaptRpcSession(await codecChannel(pc, client, params), {
      step(op, ...args) {
        const result = core.step(op, ...args);
        if (result.code === 1 && op === SessionOp.Encode) stats.sent++;
        if (result.code === 1 && op === SessionOp.Decode) stats.received++;
        return result;
      },
      close() { core.close(); },
    });
  } catch (error) {
    core.close();
    throw error;
  }
}

async function codecChannel(pc, client, params) {
  if (params.get("codec") === "dcs1" && params.get("transport") !== "http") {
    const [{loadDcs1Schema,adaptDcs1DataChannel},response] = await Promise.all([
      import("../js/src/rust_backend.js"),fetch("./echo.dcs1.json"),
    ]);
    if (!response.ok) throw Error("missing generated DCS1 binding");
    const bytes = new Uint8Array(await response.arrayBuffer());
    const schema = await loadDcs1Schema(new URL("./dc_bridge_gen/",import.meta.url),bytes);
    try { return adaptDcs1DataChannel(await endpointChannel(pc,client,params),schema); }
    finally { schema.free(); }
  }
  return endpointChannel(pc, client, params);
}

async function endpointChannel(pc,client,params) {
  if (!["connect","http"].includes(params.get("transport"))) {
    return rpcDataChannel(pc, "grpc");
  }
  const [{default: init, ConnectAdapter}, {adaptConnectDataChannel}, response] = await Promise.all([
    import("./dc_connect_gen/dc_connect_wasm.js"),
    import("../js/src/connectmux.js"),
    fetch("./echo.connect.json"),
  ]);
  if (!response.ok) throw Error("missing generated Echo binding");
  const binding = await response.json();
  // The example clients also probe an unimplemented method.
  if (!binding.methods.some(m => m.path === "/echo.Echo/Nope")) {
    binding.methods.push({path: "/echo.Echo/Nope", kind: "unary"});
  }
  await init();
  const adapter = new ConnectAdapter(JSON.stringify(binding), client);
  return adaptConnectDataChannel(await connectChannel(pc), adapter);
}
