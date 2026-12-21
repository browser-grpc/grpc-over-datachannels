// An operator-selected stdio service behind the same authorization and
// telemetry layer as a local handler. Never read commands from RPC metadata.
import {spawn} from "node:child_process";
import {Duplex} from "node:stream";
import {StreamDataChannel} from "../runtime/js/stdio.js";
import {dataClient} from "./core.mjs";

export function nativeHandler(app) {
  const argv=JSON.parse(process.env.DIRECT_STDIO);
  if(!Array.isArray(argv) || !argv[0] || !argv.every(x=>typeof x==="string"))
    throw Error("DIRECT_STDIO expects a JSON array of executable and arguments");
  const [file,...args]=argv;
  const native={...app,config:{...app.config,transport:"grpc-dc"}};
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
      const stream=Duplex.from({readable:child.stdout,writable:child.stdin});
      const dc=new StreamDataChannel(stream);
      dc.readyState="open";
      child.once("close",()=>dc.dispatchEvent(new Event("close")));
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
