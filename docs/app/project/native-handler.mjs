// An operator-selected stdio service behind the same authorization and
// telemetry layer as a local handler. Never read commands from RPC metadata.
import {spawn} from "node:child_process";
import {pipeChannel} from "./stdio.mjs";
import {dataClient,prepareBackend} from "./core.mjs";

export function nativeHandler(app) {
  const argv=JSON.parse(process.env.DIRECT_STDIO);
  if(!Array.isArray(argv) || !argv[0] || !argv.every(x=>typeof x==="string"))
    throw Error("DIRECT_STDIO expects a JSON array of executable and arguments");
  const [file,...args]=argv;
  // A stdio companion always speaks grpc-dc, even behind a Connect listener.
  const native={...app,backend:undefined,dcs1:undefined,config:{...app.config,transport:"grpc-dc",codec:"protobuf"}};
  let ready;
  let running=0;
  return async function* (requests,ctx) {
    if(running>=16) throw Error("Native service busy");
    const child=spawn(file,args,{cwd:process.env.DIRECT_CWD,stdio:["pipe","pipe","inherit"]});
    running++;
    const stop=()=>child.kill();
    try {
      await new Promise((ok,fail)=>{child.once("spawn",ok);child.once("error",fail);});
      ctx.signal?.throwIfAborted();
      ctx.signal?.addEventListener("abort",stop,{once:true});
      const dc=pipeChannel(child.stdout,child.stdin);
      await (ready ??= prepareBackend(native));
      const call=dataClient(native,dc);
      yield* call(ctx.path,requests,{signal:ctx.signal,timeoutMs:app.config.timeoutMs,
        headers:ctx.metadata.traceparent?{traceparent:ctx.metadata.traceparent}:{}});
    } finally {
      ctx.signal?.removeEventListener("abort",stop);
      stop();
      running--;
    }
  };
}
