// Read the compiler's descriptor set directly. The editor's contents are
// never evaluated as JavaScript, and credentials stay out of downloads.
import { rpcMethods, httpClient, jsonCodec } from "./assets/connect-web.js";
import { Channel } from "./assets/runtime/js/channel.js";
import { connectFrameChannel, createConnectMuxChannel, serveGeneratedService } from "./assets/runtime/js/connectmux.js";
import { memoryDataChannelPair } from "./assets/runtime/js/loopback.js";
import { createEchoService } from "./gen/echo_grpc_dc.js";
import { EchoResponse } from "./gen/echo_pb.js";

const el = name => document.getElementById("rpc-" + name);
const kinds = {unary:"unary", server_streaming:"serverStream", client_streaming:"clientStream", bidi_streaming:"bidi"};
let methods = new Map(), schema, active, report;
const mode = () => el("protocol").value;
const upload = method => ["client_streaming", "bidi_streaming"].includes(method.methodKind);

function download(name, body) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([body]));
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
el("descriptor").onclick = () => download("schema.bin", schema);
el("report").onclick = () => download("rpc-timings.json", JSON.stringify(report, null, 2));

let schemaVersion = 0;
el("import").onchange = async event => {
  const file = event.target.files[0];
  if (!file) return;
  const version = ++schemaVersion;
  try {
    if (file.size > 16 * 1024 * 1024) throw Error("Descriptor set exceeds 16 MiB.");
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (version === schemaVersion) loadSchema(bytes, file.name);
  } catch (error) {
    if (version !== schemaVersion) return;
    loadSchema(null);
    el("status").textContent = error.message;
  } finally {
    event.target.value = "";
  }
};

export function loadSchema(bytes, source) {
  schemaVersion++;
  el("source").textContent = source ? "Descriptor set · " + source +
    " · Editing a proto switches back to the editor." : "Using the editor schema";
  active?.abort();
  el("report").disabled = true;
  el("output").replaceChildren();
  schema = bytes;
  el("descriptor").disabled = !bytes;
  methods = new Map();
  el("method").replaceChildren();
  try {
    if (bytes) methods = rpcMethods(bytes);
    for (const path of methods.keys()) el("method").add(new Option(path, path));
    configure(true);
  } catch (err) {
    el("run").disabled = true;
    el("status").textContent = err.message;
  }
}

function configure(reset) {
  el("url-row").hidden = mode() === "local";
  el("url").required = mode() !== "local";
  el("url").disabled = mode() === "local";
  el("ice-row").hidden = !mode().endsWith("-dc");
  const path = el("method").value;
  const method = methods.get(path);
  el("type").textContent = "";
  el("run").disabled = true;
  if (!method) {
    el("status").textContent = "Compile a schema with a service first.";
    return;
  }
  const many = upload(method);
  const echo = path.startsWith("/echo.Echo/");
  el("type").textContent = method.methodKind.replaceAll("_"," ") + " · " + method.input.typeName +
    " → " + method.output.typeName + (many ? " · Enter an array of requests." : "");
  if (reset) {
    const sample = many ? [{message:"one"},{message:"two"}] : {message:"hello",count:3};
    el("body").value = JSON.stringify(echo ? sample : many ? [{}] : {}, null, 2);
  }
  let hint = "";
  if (!echo && mode() === "local") hint = "Choose a service transport to call your own schema.";
  if (many && mode() === "grpc-web") hint = "Choose Connect or WebRTC for request streaming.";
  el("status").textContent = hint;
  el("run").disabled = !!hint || !!active;
}
el("protocol").onchange = () => configure(false);
el("method").onchange = () => configure(true);

function loopback() {
  const [a,b] = memoryDataChannelPair();
  serveGeneratedService(connectFrameChannel(b), createEchoService({
    async unary(req,ctx) {
      if (req.delayMs > 0) await new Promise(r => setTimeout(r, Math.min(30000,req.delayMs)));
      if (req.message === "fail") throw Object.assign(Error("asked to fail"),{code:3});
      const marker = ctx.metadata["x-echo"];
      return new EchoResponse({message:"echo: " + req.message + (marker ? " ["+marker+"]" : "")});
    },
    async *serverStream(req) {
      for (let i=0; i<req.count && i<1000; i++) yield new EchoResponse({message:req.message,index:i});
    },
    async clientStream(requests) {
      const parts = [];
      for await (const req of requests) parts.push(req.message);
      return new EchoResponse({message:parts.join("+"),index:parts.length});
    },
    async *bidi(requests) {
      let i=0;
      for await (const req of requests) yield new EchoResponse({message:req.message,index:i++});
    },
  }));
  return a;
}

async function connectPeer(pc,base,signal) {
  const dc = pc.createDataChannel(mode() === "grpc-dc" ? "grpc" : "connect");
  const wait = (target,event,ready) => new Promise((resolve,reject) => {
    signal.throwIfAborted();
    if (ready()) return resolve();
    const check = () => {
      if (ready()) {
        target.removeEventListener(event,check);
        resolve();
      }
    };
    target.addEventListener(event,check,{signal});
    signal.addEventListener("abort",()=>reject(signal.reason),{once:true});
  });
  await pc.setLocalDescription();
  await wait(pc,"icegatheringstatechange",()=>pc.iceGatheringState === "complete");
  const res = await fetch(base + "/grpc-dc/signal", {
    method:"POST", body:JSON.stringify(pc.localDescription), signal, redirect:"error",
    headers:{"content-type":"application/json"},
  });
  if (!res.ok) throw Error("Signaling returned HTTP " + res.status);
  await pc.setRemoteDescription(await res.json());
  await wait(dc,"open",()=>dc.readyState === "open");
  return dc;
}

function dataClient(dc, method) {
  const client = mode() === "grpc-dc" ? new Channel(dc) : createConnectMuxChannel(connectFrameChannel(dc));
  return async function* (path, requests, opts) {
    const rpc = kinds[method.methodKind];
    const value = await client[rpc](path, upload(method) ? requests : requests[0],
      jsonCodec(method.input),jsonCodec(method.output), {
        signal:opts.signal,timeout:opts.timeoutMs,metadata:opts.headers,
        onHeaders:opts.onHeader,onTrailers:opts.onTrailer,
      });
    if (rpc === "serverStream" || rpc === "bidi") yield* value;
    else yield value;
  };
}

function traceId(size) {
  return [...crypto.getRandomValues(new Uint8Array(size))].map(v=>v.toString(16).padStart(2,"0")).join("");
}

function show(kind, value) {
  const log = el("output");
  if (log.textContent.length > 65536) return;
  const line = JSON.stringify(value);
  log.append(document.createTextNode(kind + " " + line.slice(0,8192) + (line.length>8192?"…":"") + "\n"));
}
function showHeaders(kind, value) {
  const md = Object.fromEntries(new Headers(value));
  for (const k of Object.keys(md)) if (/authorization|cookie|token|secret|key/i.test(k)) md[k]="[hidden]";
  if (Object.keys(md).length) show(kind,md);
}

el("stop").onclick = () => active?.abort();
el("form").onsubmit = async event => {
  event.preventDefault();
  if (active || el("run").disabled) return;
  const path = el("method").value;
  const method = methods.get(path);
  const timeoutMs = el("timeout").valueAsNumber;
  const count = el("count").valueAsNumber;
  const version = schemaVersion;
  const controller = active = new AbortController();
  el("options").disabled = el("run").disabled = el("report").disabled = true;
  el("stop").disabled = false;
  el("output").replaceChildren();
  el("status").textContent = "Connecting…";
  report = {path,protocol:mode(),calls:[]};
  let pc,dc,timer;
  const deadline = () => {
    clearTimeout(timer);
    timer = setTimeout(()=>controller.abort(new DOMException("Deadline exceeded","TimeoutError")),timeoutMs);
  };
  try {
    const body = JSON.parse(el("body").value);
    const requests = upload(method) ? body : [body];
    if (!Array.isArray(requests)) throw Error("Enter an array of request messages.");
    const metadata = JSON.parse(el("md").value);
    if (!metadata || Array.isArray(metadata) || typeof metadata !== "object" ||
        Object.values(metadata).some(v=>typeof v !== "string")) throw Error("Use a JSON object of string headers.");
    const headers = Object.fromEntries(new Headers(metadata));
    let base;
    if (mode() !== "local") {
      const url = new URL(el("url").value);
      if (url.username || url.password || url.search || url.hash ||
          !(url.protocol === "https:" || url.protocol === "http:" && ["localhost","127.0.0.1","[::1]"].includes(url.hostname))) {
        throw Error("Use an HTTPS base URL or local HTTP without credentials, query or fragment.");
      }
      base = url.href.replace(/\/+$/,"");
    }
    deadline();
    if (mode() === "local") dc = loopback();
    else if (mode().endsWith("-dc")) {
      pc = new RTCPeerConnection({iceServers: JSON.parse(el("ice").value)});
      dc = await connectPeer(pc,base,controller.signal);
    }
    const call = dc ? dataClient(dc,method) : httpClient(methods,base,mode());
    for (let i=0;i<count;i++) {
      deadline();
      controller.signal.throwIfAborted();
      el("status").textContent = "Running " + (i+1) + " of " + count;
      const row = {messages:0};
      if (el("trace").checked) {
        row.traceId=traceId(16);
        headers.traceparent="00-"+row.traceId+"-"+traceId(8)+"-01";
        show("Trace",row.traceId);
      }
      const start = performance.now();
      for await (const reply of call(path,requests,{
        signal:controller.signal,headers,timeoutMs,
        onHeader:md=>showHeaders("Headers",md),onTrailer:md=>showHeaders("Trailers",md),
      },true)) {
        if (++row.messages>1000) throw Error("Response limit reached (1,000 messages).");
        show("Response",reply);
      }
      row.ms=Number((performance.now()-start).toFixed(2));
      report.calls.push(row);
    }
    const times = report.calls.map(c=>c.ms).sort((a,b)=>a-b);
    report.p95=times[Math.ceil(0.95*times.length)-1];
    el("status").textContent = "OK · " + count + " call(s) · " + (count>1?"p95 ":"") + report.p95 + " ms";
  } catch (err) {
    const cause=controller.signal.reason || err;
    el("status").textContent = cause.name==="AbortError" ? "Cancelled" : cause.message || String(cause);
    report.errorCode=cause.code || cause.name;
  } finally {
    clearTimeout(timer);
    dc?.close();
    pc?.close();
    active=null;
    el("options").disabled = false;
    const message = el("status").textContent;
    configure(false);
    if (!el("run").disabled) el("status").textContent = message;
    el("stop").disabled = true;
    el("report").disabled = schemaVersion !== version;
  }
};
