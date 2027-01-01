import {asset} from "./download.mjs";
// Project composition runs in the page. Templates are plain source files,
// also used during preview, and user-supplied values stay in JSON.
import {rpcMethods,jsonCodec} from "./assets/connect-web.js";
import {application,configureCodec,backendAssets,hasDataChannel,prepareBackend,callOptions,dispatcher,inputStream,localPair} from "./project/core.mjs";
import {fields,policy} from "./project/mesh-policy.mjs";
import {respond} from "./project/sample.mjs";
import {nativeEcho,nativeEchoPaths,supportsNativeEcho} from "./project/native-echo.mjs";

const el=id=>document.getElementById("app-"+id);
const pretty=value=>JSON.stringify(value,null,2);
const encoder=new TextEncoder();
const decoder=new TextDecoder();
const labels={browser:"Browser",node:"Native Node.js",external:"Existing endpoint"};
const protocols={
  "grpc-dc":"gRPC-DC · WebRTC","connect-dc":"Connect mux · WebRTC",
  connect:"Connect · HTTP + WebSocket","grpc-web":"gRPC-Web · HTTP",grpc:"gRPC · HTTP/2",
  local:"gRPC-DC · In memory","connect-local":"Connect mux · In memory",
  stdio:"gRPC-DC · stdio","connect-stdio":"Connect mux · stdio",
};
const presets={
  web:["browser","node","grpc-dc"],pair:["browser","browser","connect-dc"],
  reverse:["node","browser","grpc-dc"],native:["node","node","grpc"],
  http:["browser","node","connect"],plugin:["node","node","stdio"],
  offline:["browser","browser","local"],external:["browser","external","connect"],
  gateway:["browser","node","connect-dc"],listener:["external","node","connect"],
};
const isRTC=t=>t.endsWith("-dc");
function allowed(t,client,server) {
  if (client==="external" && server==="external") return false;
  if (isRTC(t)) return true;
  if (t.endsWith("local")) return client===server;
  if (t.endsWith("stdio")) return client==="node" && server==="node";
  if (server==="browser") return false;
  return t!=="grpc" || client!=="browser";
}

function sample(type) {
  if (type.typeName.startsWith("google.protobuf.")) {
    return type.name==="Value" ? null : ({Timestamp:"2026-01-01T00:00:00Z",Duration:"1s",StringValue:"hello",BytesValue:"",FieldMask:"",
      BoolValue:true,Int64Value:"1",UInt64Value:"1",ListValue:[],Struct:{},Empty:{},Any:{}})[type.name] ?? 1;
  }
  const message=Object.create(null);
  for (const f of type.fields) {
    if (f.oneof || f.fieldKind!=="scalar") continue;
    const key=f.jsonName;
    message[key]=f.scalar===9?"hello":f.scalar===8?true:f.scalar===12?"AQI=":
      [3,4,6,16,18].includes(f.scalar)?"1":1;
  }
  return message;
}
function matching(m) {
  const compatible=(a,b)=>a.jsonName===b.jsonName && a.fieldKind==="scalar" &&
    b.fieldKind==="scalar" && a.scalar===b.scalar && !b.oneof;
  return m.output.fields.filter(b=>m.input.fields.some(a=>compatible(a,b))).map(f=>f.jsonName);
}
function checkNames(entries) {
  const seen=new Set();
  for (const {name} of entries) {
    const key=name.normalize("NFC").toLowerCase();
    if (/[\\:\x00-\x1f]/.test(name) || name.split("/").some(p=>!p || p==="." || p==="..") ||
        seen.has(key)) throw Error("Unsafe or duplicate project path: "+name);
    seen.add(key);
  }
}

function instructions(c) {
  const lines=[];
  if(c.direct) {
    lines.push("Start with DIRECT_AUTO=1 node start.mjs to create a private ten-minute UDP invitation. Omit DIRECT_AUTO for ordinary local signaling.");
    lines.push("Use DIRECT_IPV4_ONLY=1 for a return code, or set DIRECT_PUBLIC to an IPv4:port for a manual mapping. Router changes require DIRECT_MAP=1.");
    if(!c.forward) lines.push('For a native service in any generated language, set DIRECT_STDIO to a JSON command array such as ["./echo_server_stdio"]. Set DIRECT_CWD for its working directory. Use matching gRPC-DC stdio bindings. Each call starts a fresh process.');
    if(c.direct.mobile || c.direct.handoff) lines.push("Build and install the companion with this project’s schema.bin. Use mobile-requests.json for base64 samples. Check the server and enter tokens only in the app.");
    if(c.direct.handoff) lines.push("The four reference Echo handlers replace the sample responses.");
    lines.push("Open the printed share.html. In the client choose Direct invitation, import the QR or paste the text, then connect. Save the optional reply as reply.txt or reply.png next to share.html. Send fresh codes after an endpoint changes.");
  }
  if(c.mesh) {
    if(c.mesh.pool || c.mesh.reconnect) lines.push("Set GRPC_DC_MESH_PROVIDERS to your private provider file. See examples/mesh/README.md.");
    if(c.mesh.reconnect) lines.push("Build direct_sidecar and configure GRPC_DC_MESH_FOLLOW, GRPC_DC_MESH_MULTIADDR and GRPC_DC_MESH_DIAL.");
    if(c.mesh.rpc) lines.push("Set GRPC_DC_MESH_CERT and GRPC_DC_MESH_KEY to TLS certificate and private key paths.");
    if(c.mesh.qr || c.mesh.privacy==="zk") lines.push("Run npm ci --prefix examples/mesh --ignore-scripts.");
    if(c.mesh.privacy!=="invite" || c.mesh.relay!=="off" || !["auto","static"].includes(c.mesh.discovery))
      lines.push("Configure the mesh environment as shown in examples/mesh/README.md.");
    if(c.mesh.relay!=="off") lines.push("Build dc-relay with Cargo and place it on PATH.");
  }
  if (c.auth==="token") lines.push("Set RPC_TOKEN to a disposable token on the server and supply it at the client.");
  if (c.auth==="issuer") lines.push("Enable AUTH_INTROSPECT=1 on Vault. Set ISSUER and AUDIENCE on the server. Supply a current access token at the client.");
  if (c.forward) lines.push("Set UPSTREAM to the trusted Connect backend URL.");
  if (c.server==="external") lines.push("Set the endpoint in the browser or set RPC_URL for the CLI.");
  if (!c.transport.endsWith("stdio") && !(c.client==="node" && (c.transport.endsWith("local") || c.server==="external")))
    lines.push("Run node start.mjs in the extracted directory.");
  if(c.mesh) lines.push("Open the printed mesh dashboard URL. See examples/mesh/README.md to join through one trusted seed.");
  if (c.server==="browser" && !c.transport.endsWith("local"))
    lines.push("Open http://127.0.0.1:8090/?server and click Start server.");
  if (c.client==="browser") lines.push("Open http://127.0.0.1:8090/ and send a request.");
  if (c.client==="node") lines.push("Run node client.mjs to call every selected method.");
  if (c.client==="external") lines.push("Connect your client to the printed address.");
  return lines;
}

async function projectEntries(config,bytes,bundle) {
  const c=config, t=c.transport;
  const files=bundle.entries.filter(f=>!["manifest.json","README.md"].includes(f.name));
  const text=(name,source)=>files.push({name,data:encoder.encode(source)});
  const add=async(src,name=src)=>{
    const response=await asset(src);
    files.push({name,data:new Uint8Array(await response.arrayBuffer())});
  };
  const browser=[c.client,c.server].includes("browser");
  const native=[c.client,c.server].includes("node");
  // Only the packaged browser runtime. Native handlers and extra files
  // dropped into the project after extraction stay private.
  const runtime=files.map(f=>f.name).filter(name=>/^runtime\/js\/[\w-]+\.js$/.test(name));
  text("project/runtime-files.mjs","export default "+pretty(runtime.sort())+";\n");
  const tasks=[];
  for (const [src,name] of backendAssets(c)) {
    if (!files.some(f=>f.name===name)) tasks.push(add(src,name));
  }
  if(c.direct) {
    tasks.push(add("project/native-handler.mjs"));
    tasks.push(add("assets/app/invite-server.mjs","native/rtc/invite-server.mjs"));
    for(const file of ["invite-controls.html","invite-controls.mjs","invite-LICENSE"])
      tasks.push(add("assets/app/"+file,"project/"+file));
  }
  if(c.mesh) {
    const {unpack}=await import("./project/examples.mjs");
    const packs=["mesh","meshstun"];
    if(c.mesh.relay!=="off" || c.mesh.reconnect) packs.push("stack");
    for(const pack of packs) files.push(...(await unpack(pack)).filter(f=>!f.name.endsWith(".test.mjs")));
  }
  for (const f of ["core.mjs","node.mjs","start.mjs"]) tasks.push(add("project/"+f));
  if (c.client==="node") tasks.push(add("project/client.mjs"));
  if (browser) for (const f of ["index.html","browser.mjs"]) tasks.push(add("project/"+f));
  if (isRTC(t)) {
    tasks.push(add("project/rtc.mjs"));
    if (native) {
      tasks.push(add("assets/app/peer.mjs","native/rtc/peer.mjs"));
      for (const core of ["sctp","dtls","ice"]) {
        const name="dc_"+core+"_wasm_bg.wasm";
        tasks.push(add("assets/app/"+name,"browser-test/dc_"+core+"_gen/"+name));
      }
    }
  }
  if (c.direct || t.endsWith("stdio")) {
    tasks.push(add("project/stdio.mjs"),add("assets/app/stdio.js","runtime/js/stdio.js"));
  }
  if (t==="grpc" || c.server==="node" && ["connect","grpc-web"].includes(t))
    tasks.push(add("assets/app/http.mjs","native/http.mjs"));
  for (const name of ["LICENSE","GENERATED-CODE-LICENSE.md","NOTICE","ws-LICENSE"])
    tasks.push(add("assets/app/"+name,name));
  tasks.push(add("assets/connect-web.js"));
  if (c.server!=="external") {
    tasks.push(add("project/sample.mjs"));
    const methods=rpcMethods(bytes);
    const handlers=['// Customize one async generator per RPC. Inputs and replies use protobuf JSON.',
      'import {respond} from "./project/sample.mjs";','export const handlers=Object.create(null);'];
    if(c.direct?.handoff || c.direct?.mobile) {
      const samples=Object.create(null);
      for(const [path,requests] of Object.entries(c.requests)) {
        const codec=jsonCodec(methods.get(path).input);
        samples[path]=requests.map(request=>{
          const bytes=codec.encode(request);
          let raw="";
          for(let i=0;i<bytes.length;i+=8192) raw+=String.fromCharCode(...bytes.subarray(i,i+8192));
          return btoa(raw)||".";
        });
      }
      text("mobile-requests.json",pretty(samples)+"\n");
    }
    if(c.direct?.handoff) {
      tasks.push(add("project/native-echo.mjs"));
      handlers.unshift('import {nativeEcho} from "./project/native-echo.mjs";');
    }
    for (const path of Object.keys(c.requests)) {
      if(c.direct?.handoff && nativeEchoPaths.includes(path)) {
        handlers.push("handlers["+JSON.stringify(path)+"] = nativeEcho;");
        continue;
      }
      const m=methods.get(path);
      handlers.push("", "// "+m.input.typeName+" → "+m.output.typeName,
        "handlers["+JSON.stringify(path)+"] = async function* (requests, ctx) {",
        "  const fixture=ctx.app.config.responses[ctx.path];",
        "  yield* respond(requests,ctx,fixture,"+JSON.stringify(c.mirror?matching(m):[])+","+JSON.stringify(m.methodKind)+");","};");
    }
    text("handlers.mjs",handlers.join("\n")+"\n");
  }
  await Promise.all(tasks);
  for (const f of files) if (["project/core.mjs","project/rtc.mjs"].includes(f.name))
    f.data=encoder.encode(decoder.decode(f.data).replaceAll("../assets/runtime/","../runtime/"));
  text("app.json",pretty(c)+"\n");
  if (c.codec==="dcs1" && c.mesh?.clientAssist) {
    // A FileDescriptorSet concatenates as repeated FileDescriptorProto.
    // The application and the generated discovery RPC share one channel.
    const extra=new Uint8Array(await (await asset("assets/app/mesh.bin")).arrayBuffer());
    const joined=new Uint8Array(bytes.length+extra.length);
    joined.set(bytes); joined.set(extra,bytes.length);
    bytes=joined;
  }
  files.push({name:"schema.bin",data:bytes});
  text("package.json",pretty({private:true,type:"module",engines:{node:">=22.13"},
    scripts:{start:"node start.mjs",...(c.client==="node"?{client:"node client.mjs"}:{})}}));
  text("start.mjs",'import "./project/start.mjs";\n');
  if (c.client==="node") text("client.mjs",'import "./project/client.mjs";\n');
  text("README.md",["# "+c.name,"",labels[c.client]+" → "+labels[c.server]+" over "+protocols[t]+".",
    ...(c.backend==="rust"?["This app uses the bundled Rust/WASM RPC backend. Browser WebRTC stays native. To use JavaScript, set backend to js in app.json and restart."]:[]),
    "Use Node.js 22.13 or later."+(c.mesh?"":" Everything required for the JavaScript app is included."),"",
    ...instructions(c).map((s,i)=>String(i+1)+". "+s),"",
    "## Customize the app","",
    "Requests in app.json are arrays of protobuf JSON inputs. The CLI accepts a method path and a JSON array as arguments.",
    c.server==="external"?"The endpoint must accept the selected protocol and origin.":
    c.direct?.handoff?"Edit handlers.mjs for service logic. Direct Echo uses the request count for server streams, up to eight responses.":"Edit handlers.mjs for service logic. The sample uses the last input on client streams, two replies on server streams and one reply per bidirectional input.",
    c.codec==="dcs1"?"DCS1 is enabled for this link. The bundled Rust codec loads the local schema.bin. Other endpoints need the same method layout. The HTTP gateway upstream and native handoff use standard protobuf. Switch codec to protobuf in app.json to use the default.":"",
    "The app uses schema.bin at runtime. The gen and runtime directories include separate SDK sources. Regenerate after changing the proto files.",
    "To accept a separate browser client, set RPC_ORIGIN on the listener to the exact browser origin. The default allows same-origin requests.",
    "The included development host binds to 127.0.0.1. Set PORT to change its port. Set TLS_CERT and TLS_KEY to PEM file paths for HTTPS and RPC_URL to the matching URL on native clients. Use a trusted CA.",
    "Keep credentials out of app.json. Use RPC_METADATA for JSON client headers. This demo does not implement your business authorization policy.",
    c.monitor?"Native listeners expose the latest 100 method events at /metrics. Browser servers show events in their tab.":"",
    c.auth==="issuer"?"For the passkey example, set ISSUER=http://localhost:8088 and AUDIENCE=example.Vault. The server calls ISSUER/auth/inspect for each RPC. Recheck long streams and enforce scopes in your own handlers. Use RPC_TOKEN at the native client.":"",
    c.ice?"Browser ICE entries use urls, username and credential. Set TURN_SERVERS on Node to a JSON array of entries with address (host:port), username and password. Use short-lived credentials.":"",
    c.forward?"The gateway uses Connect HTTP and WebSocket to reach UPSTREAM. It forwards traceparent only. Client authorization stays at the gateway.":"",
    t==="grpc-web"?"Only unary and server-streaming methods are exposed. Select Connect or WebRTC to stream requests.":"",
    "","## Procedures","",...Object.keys(c.requests).map(path=>"- "+path),""].join("\n"));
  const original=JSON.parse(decoder.decode(bundle.entries.find(e=>e.name==="manifest.json").data));
  text("manifest.json",pretty({...original,app:"grpc-dc-project",files:[...files.map(f=>f.name),"manifest.json"].sort()}));
  checkNames(files);
  return files.sort((a,b)=>a.name.localeCompare(b.name));
}

export function mountBuilder({schema,build,download,languages}) {
  let methods=new Map(),source,selected,values=new Map();
  const value=id=>el(id).value;
  const checked=id=>el(id).checked;
  const status=(message,failed=false)=>{
    el("status").textContent=message;
    el("status").className=failed?"err":"";
  };
  for (const [key,label] of Object.entries(protocols)) el("transport").add(new Option(label,key));
  for (const [id,label] of languages) {
    const cb=document.createElement("input");
    cb.type="checkbox";
    cb.value=id;
    cb.checked=cb.disabled=id==="js";
    const wrapper=document.createElement("label");
    wrapper.append(cb," "+label);
    el("languages").append(wrapper);
  }
  el("all").onchange=()=>{
    for (const box of el("languages").querySelectorAll("input:not(:disabled)")) box.checked=checked("all");
  };

  const names={heartbeat:"UDP heartbeat (s)",tcpHeartbeat:"TCP heartbeat (s)",verify:"Recheck (s)",
    threshold:"Missed checks",ttl:"Contact TTL (s)",privacy:"Membership",discovery:"Mapping",
    maxPeers:"Peer limit",incremental:"Send directory changes only",syncLimit:"Syncs per IP per minute",
    pool:"Select trusted relays",transport:"Relay transport",reconnect:"Follow a Direct service",
    capacity:"Relay allocation limit",perCredential:"Allocations per credential",bandwidth:"Bytes/s per allocation",
    relay:"TURN relay",rpc:"Share RPC over TLS",qr:"QR invitations",advertise:"Allow advertising",clientAssist:"Allow client assistance"};
  for(const [key,label] of Object.entries(names)) {
    const [,initial,...allowed]=fields[key];
    const select=typeof initial==="string";
    const field=document.createElement(select?"select":"input");
    field.id="app-mesh-"+key;
    const wrapper=document.createElement("label");
    if(select) for(const option of allowed) field.add(new Option(option,option));
    else if(allowed[1]===1) field.type="checkbox";
    else Object.assign(field,{type:"number",min:allowed[0],max:allowed[1],required:true});
    field.value=initial;
    if(field.type==="checkbox") wrapper.append(field," "+label);
    else wrapper.append(label,field);
    field.onchange=update;
    el("mesh-controls").append(wrapper);
  }
  function meshPlan() {
    if(el("mesh").disabled || !checked("mesh")) return;
    const mesh={enabled:1};
    for(const key of Object.keys(names)) {
      const field=el("mesh-"+key);
      mesh[key]=field.type==="checkbox"?Number(!field.disabled && field.checked):field.value;
    }
    return mesh;
  }
  el("mesh").onchange=update;
  for(const id of ["direct","seconds","retries","keep","handoff","mobile"]) el(id).onchange=update;
  function persist() {
    if (selected) values.set(selected,[value("request"),value("response")]);
  }
  function showMethod() {
    persist();
    selected=value("method");
    const m=methods.get(selected);
    el("example").hidden=!m;
    if (!m) return;
    [el("request").value,el("response").value]=values.get(selected);
    el("types").textContent=m.methodKind.replaceAll("_"," ")+" · "+m.input.typeName+" → "+m.output.typeName;
    el("request-label").textContent=inputStream(m)?"Request array":"Request";
  }
  function update() {
    const client=value("client"),server=value("server");
    for (const opt of el("transport").options) opt.disabled=!allowed(opt.value,client,server);
    if (!allowed(value("transport"),client,server))
      el("transport").value=Object.keys(protocols).find(t=>allowed(t,client,server)) || "";
    const t=value("transport");
    configureCodec(el("codec"),el("codec-info"),t);
    el("backend").disabled=!hasDataChannel(t);
    if(el("backend").disabled) el("backend").value="js";
    el("backend-info").textContent=el("backend").disabled?"HTTP uses the selected protocol library.":
      value("backend")==="rust"?"Includes local WASM modules. Browsers handle WebRTC.":"No additional RPC modules.";
    const auth=server==="node" || server==="external";
    el("auth").disabled=!auth;
    el("issuer").disabled=server!=="node";
    if (!auth || server!=="node" && value("auth")==="issuer") el("auth").value="none";
    el("direct").disabled=client!=="browser" || server!=="node" || !isRTC(t);
    el("direct-fields").hidden=el("direct").disabled || !checked("direct");
    el("mesh").disabled=server!=="node" || t.endsWith("local") || t.endsWith("stdio");
    el("mesh-fields").hidden=el("mesh").disabled || !checked("mesh");
    el("mesh-rpc").disabled=value("auth")==="none" || t==="grpc";
    el("mesh-clientAssist").disabled=!isRTC(t) || value("auth")==="none";
    el("ice").disabled=!isRTC(t);
    el("forward").disabled=server!=="node";
    el("mirror").disabled=server==="external" || checked("forward") && server==="node";
    el("response-row").hidden=el("mirror").disabled;
    el("monitor").disabled=server==="external";
    const available=[...methods].filter(([,m])=>!value("service") || value("service")===m.parent.typeName);
    const exposed=available.filter(([,m])=>t!=="grpc-web" || !inputStream(m));
    el("mobile").disabled=el("direct-fields").hidden || t!=="grpc-dc";
    if(el("mobile").disabled) el("mobile").checked=false;
    el("handoff").disabled=el("mobile").disabled || checked("forward") ||
      !supportsNativeEcho(new Map(exposed));
    if(el("handoff").disabled) el("handoff").checked=false;
    const current=value("method");
    el("method").replaceChildren(...exposed.map(([path])=>new Option(path,path)));
    if (exposed.some(([path])=>path===current)) el("method").value=current;
    showMethod();
    el("route").textContent=labels[client]+"  →  "+labels[server];
    el("summary").textContent=exposed.length+" procedures · "+(protocols[t]||"Choose at least one endpoint")+(value("backend")==="rust"?" · Rust/WASM":"")+(value("codec")==="dcs1"?" · DCS1":"");
    const problem=!t?"Choose a client or server to generate.":!source?"Fix schema errors in the editor.":
      !available.length?"Add a service with an RPC to the schema.":!exposed.length?"gRPC-Web cannot stream requests. Select Connect or WebRTC.":"";
    el("download").disabled=el("test").disabled=!!problem;
    el("hint").textContent=problem || (exposed.length<available.length ?
      "gRPC-Web omits "+(available.length-exposed.length)+" request-streaming methods. Use Connect or WebRTC for every method." :
      server==="browser" && !t.endsWith("local") ? "Keep the server tab open while calling it." :
      t.endsWith("stdio")?"The CLI launches the server as a child process." :
      isRTC(t)?"The local host exchanges SDP. Calls travel over a WebRTC DataChannel." :
      t==="connect"?"Uses HTTP for unary and server streaming, WebSocket for request streams.":"");
    el("steps").replaceChildren(...instructions(plan()).map(s=>{
      const li=document.createElement("li");li.textContent=s;return li;
    }));
    status("");
  }
  function plan() {
    const enabled=id=>!el(id).disabled && checked(id);
    const direct=enabled("direct")?{seconds:el("seconds").valueAsNumber,retries:el("retries").valueAsNumber,keep:checked("keep")}:undefined;
    if(direct && enabled("mobile")) direct.mobile=true;
    if(direct && enabled("handoff")) direct.handoff=true;
    return {direct,mesh:meshPlan(),name:value("name").trim(),client:value("client"),server:value("server"),transport:value("transport"),
      backend:value("backend"),codec:value("codec"),auth:value("auth"),monitor:enabled("monitor"),trace:enabled("trace"),ice:enabled("ice"),
      mirror:enabled("mirror"),forward:enabled("forward"),timeoutMs:el("timeout").valueAsNumber};
  }
  function project() {
    persist();
    const config=plan();
    if(config.direct && (!el("seconds").checkValidity() || !el("retries").checkValidity() ||
        !Number.isInteger(config.direct.seconds) || !Number.isInteger(config.direct.retries)))
      throw Error("Use 10–300 seconds and 0–4 setup retries.");
    if(config.mesh) {
      config.mesh=policy({},config.mesh);
      if(config.mesh.pool && !["auto","external"].includes(config.mesh.relay))
        throw Error("Select auto or external relay mode to use a provider pool.");
      if(!config.mesh.advertise && (config.mesh.rpc || config.mesh.relay!=="off" || ["pcp","pmp"].includes(config.mesh.discovery)))
        throw Error("Enable advertising to share RPCs, request router mappings or run a relay.");
      if(config.mesh.clientAssist && methods.has("/grpcdc.mesh.v1.Discovery/Sync"))
        throw Error("Your schema already defines the mesh sync procedure.");
    }
    if (!/^[a-z][a-z0-9-]{0,47}$/.test(config.name)) throw Error("Use a project name of 1–48 lowercase letters, digits or hyphens, starting with a letter.");
    if (!el("timeout").checkValidity()) throw Error("Timeout must be 1–300000 milliseconds.");
    config.requests=Object.create(null);
    config.responses=Object.create(null);
    for (const opt of el("method").options) {
      const path=opt.value,m=methods.get(path);
      try {
        const [a,b]=values.get(path);
        const req=JSON.parse(a);
        const requests=inputStream(m)?req:[req];
        if (!Array.isArray(requests)) throw Error("Enter an array of input messages.");
        for (const item of requests) jsonCodec(m.input).encode(item);
        config.requests[path]=requests;
        if (config.server!=="external" && !config.forward) {
          const out=JSON.parse(b);
          jsonCodec(m.output).encode(out);
          config.responses[path]=out;
        }
      } catch (err) { throw Error(path+" · "+err.message); }
    }
    return config;
  }
  function load(bytes) {
    if (source===bytes) return;
    source=bytes;
    methods=new Map();
    selected=null;
    values.clear();
    let error;
    try {
      if (bytes) methods=rpcMethods(bytes);
      for (const [path,m] of methods) {
        const req=sample(m.input);
        values.set(path,[pretty(inputStream(m)?[req,req]:req),pretty(sample(m.output))]);
      }
    } catch (e) {error=e;methods=new Map();}
    const services=new Set([...methods.values()].map(m=>m.parent.typeName));
    el("service").replaceChildren(new Option("All services",""),...[...services].map(name=>new Option(name,name)));
    update();
    if (error) status(error.message,true);
  }
  function preset() {
    const [client,server,t]=presets[value("preset")];
    el("client").value=client;
    el("server").value=server;
    el("transport").value=t;
    el("forward").checked=value("preset")==="gateway";
    update();
  }
  el("preset").onchange=preset;
  for (const id of ["service","client","server","transport","backend","codec","auth","forward","monitor","trace","ice","mirror"])
    el(id).onchange=()=>{el("preset").value="";update();};
  el("method").onchange=()=>{showMethod();status("");};
  el("test").onclick=async()=>{
    try {
      const c=project(),path=value("method"),m=methods.get(path);
      const app=application({...c,auth:"none",transport:c.transport.startsWith("connect")?"connect-local":"local"},source);
      const handlers={[path]:(requests,ctx)=>respond(requests,ctx,c.responses[path]??sample(m.output),c.mirror?matching(m):[],m.methodKind)};
      if(c.direct?.handoff && nativeEchoPaths.includes(path)) handlers[path]=nativeEcho;
      let pair;
      try {
        await prepareBackend(app);
        pair=localPair(app,dispatcher(app,handlers));
        const out=[];
        for await (const v of pair.call(path,c.requests[path],callOptions(c))) out.push(v);
        status("Local sample · "+out.length+" replies\n"+pretty(out));
      } finally { pair?.close(); app.dcs1?.free(); }
    } catch (e) {status(e.message,true);}
  };
  el("download").onclick=async()=>{
    try {
      const bytes=source;
      const config=project();
      const langs=[...el("languages").querySelectorAll("input:checked")].map(cb=>cb.value);
      el("form").disabled=true;
      status("Generating application and "+langs.length+" SDK targets…");
      const bundle=await build(langs,config.codec);
      if (bytes!==schema()) throw Error("Schema changed. Generate the app again.");
      const files=await projectEntries(config,bytes,bundle);
      if (bytes!==schema()) throw Error("Schema changed. Generate the app again.");
      download(files,config.name+".zip","Application generated");
      const missing=bundle.missing;
      status(config.name+".zip · "+files.length+" files · "+window.__generatedVia+
        (missing.length?"\nCheck missing SDK files in manifest.json: "+missing.join(", "):""),!!missing.length);
    } catch (e) {status(e.message,true);}
    finally {el("form").disabled=false;}
  };
  preset();
  load(schema());
  import("./project/examples.mjs").then(({mountExamples})=>mountExamples(languages,download,checkNames))
    .catch(e=>document.getElementById("kit-status").textContent=e.message);
  return {load};
}
