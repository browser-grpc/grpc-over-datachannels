import "./cellular-peer.mjs";

// The fragment never reaches the HTTP server, logs or referrer.
const ticket=location.hash.slice(1);
history.replaceState(null,"",location.pathname);
const status=document.querySelector("h1");
const output=document.querySelector("pre");
const socket=new WebSocket((location.protocol==="https:"?"wss://":"ws://")+location.host+"/pair");
socket.onopen=()=>socket.send(JSON.stringify({ticket}));
socket.onclose=()=>{if(!finished) status.textContent="Session closed";};
let finished=false;
socket.onmessage=async event=>{
  const {id,method,args,message}=JSON.parse(event.data);
  if(message) {
    status.textContent=message;
    if(args) {finished=true;output.textContent=args.join("\n");}
    return;
  }
  if(!["describe","accept","route","check","received","measure"].includes(method)) return;
  try {
    const value=await globalThis.cellTest[method](...args);
    socket.send(JSON.stringify({id,value:value??null}));
  } catch {
    socket.send(JSON.stringify({id,failed:true}));
  }
};
