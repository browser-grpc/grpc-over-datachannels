import {readFileSync} from "node:fs";
import {timingSafeEqual} from "node:crypto";
import {application,prepareBackend,dispatcher} from "./core.mjs";

export const read=path=>readFileSync(new URL("../"+path,import.meta.url));
export const config=JSON.parse(read("app.json"));
export const app=application(config,read("schema.bin"));
if ([config.client,config.server].includes("node")) await prepareBackend(app);
export const base=process.env.RPC_URL || "http://127.0.0.1:"+(process.env.PORT||8090);
export const events=[];
export const ice=()=>config.ice ? JSON.parse(process.env.TURN_SERVERS || "[]") : [];
export async function service() {
  const {handlers}=await import("../handlers.mjs");
  const {RPC_TOKEN,ISSUER,AUDIENCE,UPSTREAM}=process.env;
  if (config.auth==="token" && !RPC_TOKEN) throw Error("Set RPC_TOKEN on the server.");
  if (config.auth==="issuer" && (!AUDIENCE || !trusted(ISSUER) || new URL(ISSUER).origin!==ISSUER))
    throw Error("Set ISSUER to a trusted HTTPS origin and set AUDIENCE.");
  async function authorize(value,signal) {
    if (typeof value!=="string" || !value.startsWith("Bearer ") || value.length>8199) return false;
    if (config.auth==="token") {
      const expected=Buffer.from("Bearer "+RPC_TOKEN), actual=Buffer.from(value);
      return expected.length===actual.length && timingSafeEqual(expected,actual);
    }
    try {
      const timeout=AbortSignal.timeout(3000);
      const res=await fetch(ISSUER+"/auth/inspect",{method:"POST",redirect:"error",body:"{}",
        headers:{authorization:value,origin:ISSUER,"content-type":"application/json"},
        signal:signal?AbortSignal.any([signal,timeout]):timeout});
      if (!res.ok) return false;
      const {iss,aud,sub}=await res.json();
      return iss===ISSUER && aud===AUDIENCE && !!sub;
    } catch { return false; }
  }
  if(app.mesh?.c.clientAssist && config.auth!=="none" && config.transport.endsWith("-dc")) {
    const {createDiscoveryService}=await import("../examples/mesh/mesh_grpc_dc.js");
    const {Directory}=await import("../examples/mesh/mesh_pb.js");
    const {StatusError}=await import("../runtime/js/codec.js");
    app.discovery=createDiscoveryService({async sync(input,ctx) {
      if(!await authorize(ctx.metadata.authorization,ctx.signal)) throw new StatusError(16,"Access token required");
      return new Directory({records:await app.mesh.assist(input.records)});
    }});
  }
  if(config.direct && process.env.DIRECT_STDIO) {
    if(config.forward) throw Error("Choose only one upstream service");
    const {nativeHandler}=await import("./native-handler.mjs");
    const serve=nativeHandler(app);
    for(const path of app.methods.keys()) handlers[path]=serve;
  }
  if (config.forward) {
    if (!trusted(UPSTREAM)) throw Error("Set UPSTREAM to a trusted Connect service.");
    const {webClient}=await import("./core.mjs");
    const call=webClient({...app,config:{...config,transport:"connect",codec:"protobuf"}},UPSTREAM);
    for (const path of app.methods.keys()) handlers[path]=(input,ctx)=>call(path,input,{
      signal:ctx.signal,headers:ctx.metadata.traceparent ? {traceparent:ctx.metadata.traceparent} : {},
      timeoutMs:config.timeoutMs,
    });
  }
  return dispatcher(app,handlers,{authorize,observe(event) {
    if (config.monitor) {
      events.push(event);
      if (events.length>100) events.shift();
    }
    console.error(JSON.stringify(event));
  }});
}
export function trusted(value) {
  if (!value) return false;
  const u=new URL(value);
  return !u.username && !u.password && !u.search && !u.hash &&
    (u.protocol==="https:" || u.protocol==="http:" && ["localhost","127.0.0.1","[::1]"].includes(u.hostname));
}
