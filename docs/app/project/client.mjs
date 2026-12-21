import {fileURLToPath} from "node:url";
import {spawn} from "node:child_process";
import {Duplex} from "node:stream";
import {app,base,config,ice,service,trusted} from "./node.mjs";
import {dataClient,localPair,webClient,callOptions} from "./core.mjs";

async function connect() {
  const t=config.transport;
  if (t.endsWith("local")) return localPair(app,await service());
  if (t.endsWith("stdio")) {
    const {StreamDataChannel}=await import("../runtime/js/stdio.js");
    const child=spawn(process.execPath,[fileURLToPath(new URL("./start.mjs",import.meta.url))],{stdio:["pipe","pipe","inherit"]});
    const dc=new StreamDataChannel(Duplex.from({readable:child.stdout,writable:child.stdin}));
    dc.readyState="open";
    return {call:dataClient(app,dc),close:()=>child.kill()};
  }
  if (!trusted(base)) throw Error("RPC_URL must be HTTPS or local HTTP.");
  if (t.endsWith("-dc")) {
    const {dial}=await import("./rtc.mjs");
    return dial(base,ice(),dc=>dataClient(app,dc),AbortSignal.timeout(30000));
  }
  if (t==="grpc") {
    const {grpcClient}=await import("../native/http.mjs");
    return {call:grpcClient(app.methods,base)};
  }
  return {call:webClient(app,base)};
}
const endpoint=await connect();
try {
  const cache=process.env.GRPC_DC_MESH_CLIENT_CACHE;
  if(cache && endpoint.call.share) {
    const {readFile,writeFile,rename}=await import("node:fs/promises");
    let records=[];
    try { records=JSON.parse(await readFile(cache,"utf8")); }
    catch(e) { if(e.code!=="ENOENT") throw e; }
    const next=await endpoint.call.share(records,callOptions(config,{token:process.env.RPC_TOKEN}));
    const tmp=cache+"."+process.pid+".tmp";
    await writeFile(tmp,JSON.stringify(next),{mode:0o600,flag:"wx"});
    await rename(tmp,cache);
  }
  const path=process.argv[2];
  for (const key of path?[path]:app.methods.keys()) {
    const m=app.methods.get(key);
    if (!m) throw Error("Unknown method "+key);
    const requests=process.argv[3]?JSON.parse(process.argv[3]):config.requests[key];
    if (!Array.isArray(requests)) throw Error("Pass a JSON array of requests");
    const opts=callOptions(config,{token:process.env.RPC_TOKEN,metadata:JSON.parse(process.env.RPC_METADATA||"{}")});
    for await (const value of endpoint.call(key,requests,opts)) console.log(JSON.stringify({path:key,value}));
  }
} finally {endpoint.close?.();}
