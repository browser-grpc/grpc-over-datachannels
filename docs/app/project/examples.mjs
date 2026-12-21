// Standalone demos are assembled from shared source groups on demand.
const kit=id=>document.getElementById("kit-"+id);
const rtc="rtc cores";
const rust="rust connect";
const passkeys="npm ci --prefix examples/passwordless --ignore-scripts";
const projects={
  native:["Native Echo pair","matrix","Choose any two installed languages. Node 22+ and Bash run the stdio pair and check all four RPC shapes.","node run.mjs"],
  browser:["Browser Echo · 16 runtimes",rtc+" browser python ruby php","Choose a client or server and either DataChannel protocol in the browser. Clients call Node. Server mode runs both peers in one tab. Install the worker dependencies first.","npm ci --prefix browser-test --ignore-scripts\nnode examples/browser/server.mjs"],
  starter:["Browser Echo · WebSocket signaling",rtc,"Run a browser client against a native Node WebRTC service.","node examples/starter/server.mjs"],
  signaling:["HTTP signaling",rtc+" signaling","Exchange an SDP offer and answer over HTTP.","node examples/signaling/server.mjs"],
  rendezvous:["Rendezvous",rtc+" rendezvous","Connect to a fixed service using a published descriptor.","node examples/rendezvous/server.mjs"],
  "rendezvous-auth":["Signed rendezvous",rtc+" rendezvous-auth","Try issuer-signed access to the rendezvous service.","node examples/rendezvous-auth/server.mjs"],
  direct:["WebRTC Direct and TURN",rtc+" direct","Run the Node server, then pass its multiaddress to examples/direct/client.mjs. See examples/direct/README.md for TURN.","node examples/direct/server.mjs"],
  mesh:["Self-healing mesh and TURN",rtc+" mesh stack","Exchange signed QR invitations between local nodes. See examples/mesh/README.md for recovery, private membership and the optional Rust relay.","npm ci --prefix examples/mesh --ignore-scripts\nGRPC_DC_MESH_ENABLED=1 GRPC_DC_MESH_ADVERTISE=1 GRPC_DC_MESH_QR=1 node examples/mesh/main.mjs"],
  relay:["TURN relay",rust+" relay","Build the local relay and sidecar with Cargo. Follow examples/relay/README.md to issue credentials and start the peers.","cargo build --release --manifest-path webrtc/rust/Cargo.toml --bin dc-relay --example direct_sidecar"],
  passwordless:["Discoverable passkeys and JWT",rtc+" passwordless","Try sign-in and revocation in a passkey-capable browser with Node 22.13 or newer.",passkeys+"\nnode examples/passwordless/server.mjs"],
  trust:["Anonymous membership and peer attestations",rtc+" passwordless trust","Experimental practice mode. Use two profiles. The build fetches and verifies the proving artifacts.",passkeys+"\n(cd examples/trust && npm ci --ignore-scripts && npm run build)\nAUTH_TRUST=1 TRUST_PRACTICE=1 node examples/passwordless/server.mjs"],
  monitoring:["Live monitoring dashboard",rtc+" monitoring go python","Watch calls from the browser with the Go 1.26 monitoring sidecar.","(cd go && go run ./cmd/grpc-dc-monitor -listen 127.0.0.1:0 -- node ../examples/monitoring/browser.mjs)"],
  tracing:["Distributed tracing and OTLP","tracing","Follow a request across three services, then export spans to a local receiver.","node examples/tracing/multiservice.mjs\nnode examples/tracing/otlp.mjs"],
  events:["Event bus","","Publish and subscribe to events on a local channel.","node js/examples/eventbus_demo.js"],
  edge:["Connect HTTP listener","go edge","Use Go 1.26 and Cargo to expose a Node stdio service over Connect HTTP and WebSocket.","bash scripts/build-connect-cores.sh\n(cd apps/connect-edge && go run . -mode listen -binding testdata/echo.connect.json -listen 127.0.0.1:8090 -websocket -- node ../../js/examples/echo_stdio.mjs server)"],
  "plugin-host":["Plugin host and service registry",rust+" plugin-host","Build a Rust host with a Node plugin. Follow examples/plugin-host/README.md to run the three processes.","cargo build --manifest-path rust/Cargo.toml --features webrtc --example plugin_host"],
  kafka:["Kafka proxy",rust+" kafka","Requires a Kafka broker. See KAFKA.md for TLS, authentication and client examples.","cargo run --manifest-path apps/kafka-proxy/Cargo.toml -- --tcp 127.0.0.1:8090 --broker 127.0.0.1:9092"],
};

async function fetchAsset(path) {
  const res=await fetch(path);
  if (!res.ok) throw Error("Missing "+path+". Rebuild the web app.");
  return res;
}
export async function unpack(id) {
  const res=await fetchAsset("assets/kits/"+id+".pack");
  const stream=res.body.pipeThrough(new DecompressionStream("gzip"));
  const bytes=new Uint8Array(await new Response(stream).arrayBuffer());
  const header=bytes.indexOf(10);
  const names=JSON.parse(new TextDecoder().decode(bytes.subarray(0,header)));
  let offset=header+1;
  const files=names.map(([name,size])=>{
    const data=bytes.subarray(offset,offset+size);
    offset+=size;
    return {name,data};
  });
  if (offset!==bytes.length) throw Error("Incomplete source archive "+id);
  return files;
}

export async function mountExamples(languages,download,checkNames) {
  const catalog=await (await fetchAsset("assets/kits/catalog.json")).json();
  for (const [id,[title]] of Object.entries(projects)) kit("project").add(new Option(title,id));
  for (const [id,label] of languages) if (id==="js" || id in catalog) {
    for (const role of ["client","server"]) kit(role).add(new Option(label,id));
  }
  kit("server").value="python";
  const status=s=>kit("feedback").textContent=s;
  function choice() {
    const id=kit("project").value;
    const [title,groups,notes,commands]=projects[id];
    const packs=new Set(["base",...groups.split(" ").filter(Boolean)]);
    const pair={client:kit("client").value,server:kit("server").value,protocol:kit("protocol").value};
    let description=notes;
    if (id==="native") {
      for (const lang of [pair.client,pair.server]) {
        if (lang!=="js") packs.add(lang);
        if (["rust","cpp","c","swift","zig"].includes(lang)) {
          packs.add("rust");
          packs.add("connect");
        }
      }
      if (pair.protocol==="connect") { packs.add("connect");packs.add("edge"); }
      if (packs.has("connect")) description+=" Install Rust and Cargo for the shared runtime or Connect adapter.";
    }
    if (packs.has("rust") || packs.has("go")) packs.add("stack");
    if (id==="edge" || id==="native" && packs.has("go")) packs.add("ffi");
    if (id==="native" && packs.has("go")) description+=" Go 1.26 needs Cargo and a C compiler for its WebRTC libraries.";
    return {id,title,packs:[...packs],commands,description,pair};
  }
  function refresh() {
    const {id,packs,commands,description}=choice();
    kit("native").hidden=id!=="native";
    kit("commands").textContent=commands;
    kit("description").textContent=description;
    const size=packs.reduce((n,k)=>n+catalog[k],0);
    kit("download").disabled=!size;
    status(size?"Fetches "+(size/1048576).toFixed(2)+" MiB of shared assets.":"This build lacks the browser runtime bundles. Run make artifacts and rebuild.");
  }
  for (const id of ["project","client","server","protocol"]) kit(id).onchange=refresh;
  refresh();
  kit("download").onclick=async()=>{
    const {id,title,packs,commands,description,pair}=choice();
    const text=(name,s)=>({name,data:new TextEncoder().encode(s)});
    kit("download").disabled=true;
    try {
      status("Assembling "+title+"…");
      const files=(await Promise.all(packs.map(unpack))).flat();
      if (id==="native") {
        files.push(text("run.mjs",await (await fetchAsset("project/pair.mjs")).text()));
        files.push(text("pair.json",JSON.stringify(pair,null,2)+"\n"));
      }
      if (packs.includes("go")) {
        const modules=["./go","./webrtc/go"];
        if (id==="edge") modules.push("./apps/connect-edge");
        files.push(text("go.work","go 1.26.0\n\nuse (\n  "+modules.join("\n  ")+"\n)\n"));
      }
      files.push(text("README.md",["# "+title,"",description,"",
        id==="native"?pair.client+" → "+pair.server+" over "+pair.protocol+". See js/test/interop-languages.mjs for build commands.":"",
        "Run these commands from this directory. Use Node 22.13+ for JavaScript. Some examples download dependencies or start network listeners. Use a trusted development environment.",
        "","    "+commands.replaceAll("\n","\n    "),"", "The included source files support this example. Other repository workflows may need additional files.",""].join("\n")));
      checkNames(files);
      const name=id==="native"?[pair.client,pair.server,pair.protocol].join("-"):id;
      download(files,"grpc-dc-"+name+".zip","Example generated");
      status(title+" · "+files.length+" files");
    } catch (err) { status(err.message); }
    finally { kit("download").disabled=false; }
  };
}
