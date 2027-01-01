import {application,prepareBackend,callOptions,dispatcher,dataClient,dataServer,localPair,inputStream,webClient} from "./core.mjs";
const $=id=>document.getElementById(id);
const status=text=>$("status").textContent=text;
let active,contacts=[];
function log(value) {
  const out=$("output");
  out.textContent=(out.textContent+JSON.stringify(value)+"\n").slice(-65536);
}
async function start() {
  const config=await (await fetch("/app.json")).json();
  const app=application(config,new Uint8Array(await (await fetch("/schema.bin")).arrayBuffer()));
  await prepareBackend(app);
  const t=config.transport;
  const local=t.endsWith("local"),rtc=t.endsWith("-dc");
  const serving=!local && config.server==="browser" &&
    (config.client!=="browser" || new URLSearchParams(location.search).has("server"));
  const client=config.client==="browser" && !serving;
  const remote=config.server==="external";
  const role=serving?"Browser server":client?"Browser client":"Native server";
  document.title=$("title").textContent=config.name;
  $("kind").textContent=role+" · "+t+(app.backend?" · Rust/WASM":"");
  $("info").textContent=app.methods.size+" procedures · "+config.auth+" authentication";
  $("other").hidden=!client || local || config.server!=="browser";
  $("iceRow").hidden=!rtc || !config.ice;
  $("tokenRow").hidden=config.auth==="none";
  const assist=client && config.mesh?.clientAssist;
  $("assistRow").hidden=!assist;
  $("urlRow").hidden=!remote && !assist;
  if(assist && !remote) $("url").value=location.origin;
  $("timeout").value=config.timeoutMs;
  $("client").hidden=!client;
  if (!client) $("log").textContent="Activity";
  if (!serving && !client) {
    $("start").hidden=$("stop").hidden=true;
    status("Run node client.mjs from the project directory to make calls.");
    if (config.monitor) setInterval(async()=>{
      const events=await (await fetch("/metrics")).json();
      $("output").textContent=events.map(e=>JSON.stringify(e)).join("\n") || "Waiting for calls…";
    },1500);
    return;
  }
  if (client) {
    for (const path of app.methods.keys()) $("method").add(new Option(path,path));
    $("method").onchange=()=>{
      const path=$("method").value,m=app.methods.get(path);
      $("types").textContent=m.methodKind.replaceAll("_"," ")+" · "+m.input.typeName+" → "+m.output.typeName+
        (inputStream(m)?" · Send an array of messages":"");
      const values=config.requests[path];
      $("body").value=JSON.stringify(inputStream(m)?values:values[0],null,2);
    };
    $("method").onchange();
  } else {
    $("start").textContent="Start server";
    $("stop").textContent="Stop server";
  }
  let directCall;
  if(config.direct && client) {
    const {mountInvitation}=await import("./invite-controls.mjs");
    $("directPane").innerHTML=await (await fetch("/project/invite-controls.html")).text();
    $("directSection").hidden=false;
    $("seconds").value=config.direct.seconds;
    $("retries").value=config.direct.retries;
    $("keep").checked=config.direct.keep;
    $("direct").onchange=()=>{
      $("directPane").hidden=!$("direct").checked;
      $("iceRow").hidden=$("direct").checked || !config.ice;
      $("urlRow").hidden=$("direct").checked || !assist;
      if(!$("direct").checked) $("cancel").click();
    };
    mountInvitation({
      handoff:config.direct.handoff===true || config.direct.mobile===true,
      opened:dc=>{directCall=dataClient(app,dc);status("Connected. Choose a procedure.");},
      closed:()=>{directCall=null;status("Disconnected");}
    });
  }
  status("Ready");
  $("start").disabled=false;
  $("stop").onclick=()=>active?.abort();
  $("start").onclick=async()=>{
    const run=active=new AbortController();
    $("start").disabled=true;
    $("stop").disabled=false;
    $("output").textContent="";
    const peers=new Set();
    let endpoint,timer;
    try {
      const dispatch=serving || local ? dispatcher(app,(await import("../handlers.mjs")).handlers,{observe:log}) : null;
      const direct=config.direct && $("direct").checked;
      const ice=rtc && !direct?JSON.parse($("ice").value):[];
      if (serving) {
        const {signal,answer}=await import("./rtc.mjs");
        // An abandoned offer must not block the next client for 30 seconds.
        // Bound in-flight handshakes and isolate errors to the failed peer.
        const pending=new Set();
        status("Listening");
        while (!run.signal.aborted) {
          if (pending.size>=8) await Promise.race(pending);
          const {id,sdp,ready,readyProbe}=await signal(location.origin,"wait",{},run.signal);
          if (!id) continue;
          const task=answer(sdp,ice,(dc,close)=>{
            peers.add(close);
            dataServer(app,dc,dispatch);
            log({event:"Connected"});
            dc.addEventListener("close",()=>peers.delete(close));
          },(value,limit,probe)=>signal(location.origin,"reply",{id,sdp:value,readyProbe:probe},limit),
          ready,run.signal,readyProbe)
            .catch(()=>{ if (!run.signal.aborted) log({event:"Handshake failed"}); })
            .finally(()=>pending.delete(task));
          pending.add(task);
        }
        status("Stopped");
        return;
      }
      const path=$("method").value,m=app.methods.get(path);
      const body=JSON.parse($("body").value), requests=inputStream(m)?body:[body];
      if (!Array.isArray(requests)) throw Error("Enter a JSON array for this method.");
      const timeoutMs=$("timeout").valueAsNumber;
      if (!$("timeout").checkValidity() || !timeoutMs) throw Error("Enter a valid timeout.");
      const opts=callOptions(config,{token:$("token").value,metadata:JSON.parse($("metadata").value),signal:run.signal,timeoutMs});
      const url=!direct && (remote||assist)?new URL($("url").value):new URL(location.origin);
      if (url.username || url.password || url.hash || url.search || !(url.protocol==="https:" ||
        url.protocol==="http:" && ["127.0.0.1","localhost","[::1]"].includes(url.hostname))) throw Error("Use HTTPS or localhost.");
      const base=url.href.replace(/\/+$/,"");
      timer=setTimeout(()=>run.abort(new Error("Deadline exceeded")),timeoutMs);
      const start=performance.now();
      status("Connecting…");
      if (direct) {
        if(!directCall) throw Error("Connect using the invitation first.");
        endpoint={call:directCall};
      } else if (local) endpoint=localPair(app,dispatch);
      else if (rtc) {
        const {dial}=await import("./rtc.mjs");
        endpoint=await dial(base,ice,dc=>dataClient(app,dc),run.signal,{browserServer:config.server==="browser"});
      } else endpoint={call:webClient(app,base)};
      let count=0;
      for await (const item of endpoint.call(path,requests,opts)) {
        log(item);
        count++;
      }
      let result="OK · "+count+" replies · "+Math.round(performance.now()-start)+" ms";
      if(assist && $("assist").checked && endpoint.call.share) {
        try {
          contacts=await endpoint.call.share(contacts,opts);
          result+=" · "+contacts.length+" mesh records";
        } catch {result+=" · Mesh exchange unavailable";}
      }
      status(result);
    } catch (error) {
      status(run.signal.aborted ? run.signal.reason?.name==="AbortError"?"Stopped":run.signal.reason.message : error.message);
    } finally {
      if (serving) run.abort();
      clearTimeout(timer);
      endpoint?.close?.();
      for (const close of peers) close();
      $("start").disabled=false;
      $("stop").disabled=true;
      active=null;
    }
  };
}
start().catch(e=>status(e.message));
