// The existing worker and facade examples only see their usual message API.
// Conversion to Connect is inside the browser, before SCTP.
export async function connectChannel(pc) {
  const params = new URLSearchParams(location.search);
  if (params.get("transport") !== "http") return pc.createDataChannel("connect");
  const {httpDataChannel} = await import("./connect_http_gen/connect-web.js");
  const schema = await fetch("./connect_http_gen/echo.bin");
  if (!schema.ok) throw Error("missing descriptor set");
  return httpDataChannel(new Uint8Array(await schema.arrayBuffer()), params.get("backend"));
}

export async function echoChannel(pc, client) {
  if (!["connect","http"].includes(new URLSearchParams(location.search).get("transport"))) {
    return pc.createDataChannel("grpc");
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
