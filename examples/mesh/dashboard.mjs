const $=id=>document.getElementById(id);
const message=text=>$("message").textContent=text;
const describe=p=>[p.id,p.rpc?p.rpc+" via https://"+p.tcp:"",p.hint?"bootstrap only":"",p.tcp?"TCP "+p.tcp:"",p.udp?"UDP "+p.udp:"",
  p.allocation?"TURN allocation "+p.allocation:""].filter(Boolean).join(" · ");
const fields=["heartbeat","tcpHeartbeat","verify","threshold","ttl"];
async function call(route,body) {
  const response=await fetch("/"+route,body?{method:"POST",headers:{"content-type":"application/json"},
    body:JSON.stringify(body)}:{});
  const data=await response.json();
  if(!response.ok) throw Error(data.error);
  return data;
}
let reviewed,expires=0,loaded=false;
function hide() {
  $("invite").hidden=true;
  $("qr").removeAttribute("src");
  $("code").value="";
  expires=0;
}
const short=id=>id.slice(-9);
let selected,latest;
function graphic(name,attrs,parent,text) {
  const el=document.createElementNS("http://www.w3.org/2000/svg",name);
  for(const [k,v] of Object.entries(attrs)) el.setAttribute(k,v);
  if(text) el.textContent=text;
  parent.append(el);
  return el;
}
function topology(s) {
  latest=s;
  const graph=$("graph"),query=$("filter").value.trim().toLowerCase();
  const all=s.contacts.filter(p=>p.tcp||p.udp||p.allocation);
  const contacts=all.filter(p=>!query || describe(p).toLowerCase().includes(query));
  const peer=all.find(p=>p.id===selected);
  const displayed=contacts.slice(0,8);
  if(peer && contacts.includes(peer) && !displayed.includes(peer)) displayed[7]=peer;
  const height=Math.max(150,displayed.length*52+26);
  graph.setAttribute("viewBox","0 0 520 "+height);
  graph.replaceChildren();
  const pick=id=>{selected=id;topology(s);};
  const node=(x,y,id,label,fill)=>{
    const g=graphic("g",{tabindex:0,role:"button","aria-label":label},graph);
    graphic("rect",{x,y:y-19,width:195,height:38,rx:8,fill},g);
    graphic("text",{x:x+97,y:y+5,"text-anchor":"middle",fill:"#fff"},g,label);
    g.onclick=()=>pick(id);
    g.onkeydown=e=>{if(e.key==="Enter"||e.key===" "){e.preventDefault();pick(id);}};
  };
  const positions=new Map(displayed.map((p,i)=>[p.id,(height-(displayed.length-1)*52)/2+i*52]));
  for(const p of displayed) {
    const y=positions.get(p.id);
    const via=s.provider.provider===p.id || s.follower?.provider===p.id;
    graphic("path",{d:"M210 "+height/2+" C262 "+height/2+" 245 "+y+" 300 "+y,
      fill:"none",stroke:via?"#007862":"#86a0aa","stroke-width":via?4:2,
      "stroke-dasharray":p.link?.at || via?"none":"5 5"},graph);
    if(positions.has(p.via)) graphic("path",{d:"M495 "+y+" H507 V"+positions.get(p.via)+" H495",
      stroke:"#007862","stroke-width":2,fill:"none"},graph);
  }
  node(15,height/2,null,"This node · "+s.state,"#123949");
  for(const p of displayed) node(300,positions.get(p.id),p.id,
    (p.relay?"Relay ":p.hint?"Hint ":"Peer ")+short(p.id),
    p.link?.failures?"#9d491d":p.id===selected?"#166393":p.relay?"#006657":"#35566b");
  $("legend").textContent="Showing "+displayed.length+" of "+contacts.length+
    " matches. Solid lines show observed exchanges, dashed lines show directory contacts and green lines show relay routes.";
  $("selected").textContent=peer?"Contact "+short(peer.id):"This node";
  const details=peer?[describe(peer),peer.relay?"Allocations "+peer.used+" / "+peer.capacity:"",
    peer.link?.at?"Last sync "+new Date(peer.link.at*1000).toLocaleTimeString():"",
    peer.link?.latency!=null?"Round trip "+peer.link.latency+" ms":"",
    peer.link?.failures?"Failed checks "+peer.link.failures:"",
    peer.via?"Via "+short(peer.via)+" over "+peer.transport:"",
    "Expires "+new Date(peer.expires*1000).toLocaleTimeString()]:
    [s.provider.provider?"Provider "+short(s.provider.provider):"",s.provider.transport?"TURN over "+s.provider.transport:"",
    s.follower?"Direct client "+s.follower.state+" · "+s.follower.connections+" connections":"",
    s.relay?"Allocations "+s.usage.used+" / "+s.usage.capacity+" · "+s.usage.bytes+" bytes":"",
    "Rejected syncs "+s.usage.rejected+" · Relay denials "+s.usage.denied];
  $("detail").textContent=details.filter(Boolean).join("\n");
  $("counters").textContent="Directory records sent "+s.sync.sent+" · Received "+s.sync.received+" · Incremental syncs "+s.sync.incremental;
  $("contacts").replaceChildren(...contacts.map(p=>{
    const item=document.createElement("li"),button=document.createElement("button");
    button.textContent=short(p.id);
    button.onclick=()=>pick(p.id);
    item.append(button,describe(p));return item;
  }));
  $("history").replaceChildren(...s.history.slice().reverse().map(row=>{
    const item=document.createElement("li"),time=document.createElement("time");
    time.textContent=new Date(row.at*1000).toLocaleTimeString();
    item.append(time,row.event);return item;
  }));
}
$("filter").oninput=()=>{if(latest) topology(latest);};
async function refresh() {
  if(expires && Date.now()>=expires) hide();
  try {
    const s=await call("status");
    $("title").textContent=s.mesh+" · "+s.state;
    $("identity").textContent=s.id;
    $("summary").replaceChildren(...Object.entries({"Active peers":s.peers,"Missed checks":s.missed,
      "Recoveries":s.recoveries,"Access":s.privacy}).map(([k,v])=>{
      const box=document.createElement("div"),strong=document.createElement("strong");
      strong.textContent=v;box.append(k,strong);return box;
    }));
    $("routes").textContent=["UDP "+(s.endpoints.udp||"unverified"),"TCP "+(s.endpoints.tcp||"unverified"),
      s.rpc?s.rpc+" via https://"+s.endpoints.tcp:"",s.relay?"Serving TURN":"",s.allocation?"Allocation "+s.allocation:"",s.divergent?"Mappings disagree":""].filter(Boolean).join(" · ");
    $("policy").textContent="Discovery "+s.options.discovery+" · Relay "+s.options.relay+
      " · Client assistance "+(s.clientAssist?"on":"off");
    topology(s);
    $("suggestions").hidden=!s.referrals.length;
    const list=$("referrals");
    if(list.dataset.version!==JSON.stringify(s.referrals)) {
      list.dataset.version=JSON.stringify(s.referrals);
      list.replaceChildren(...s.referrals.map(p=>{
        const item=document.createElement("li"),button=document.createElement("button");
        button.textContent="Trust this key";
        button.onclick=async()=>{
          button.disabled=true;
          try {
            await call("approve",{id:p.id,sequence:p.sequence});
            message("Contact accepted. Requesting a fresh check…");
          } catch {message("Review the latest contact and try again.");button.disabled=false;}
        };
        item.append(describe(p)," ",button);
        return item;
      }));
    }
    $("sharing").hidden=!s.qr;
    $("show").disabled=!s.options.advertise;
    if(!loaded) for(const key of fields) $(key).value=s.options[key];
    loaded=true;
  } catch {message("Dashboard unavailable");}
  finally {setTimeout(refresh,1500);}
}
function action(id,fn,event="onclick") {
  $(id)[event]=async e=>{
    e.preventDefault();message("");
    try {await fn();} catch(error) {message(error.message);}
  };
}
action("settings",async()=>{
  await call("settings",Object.fromEntries(fields.map(key=>[key,$(key).valueAsNumber])));
  loaded=false;message("Settings applied. Rechecking…");
},"onsubmit");
action("retry",async()=>{await call("recover",{});message("Checking endpoints…");});
action("show",async()=>{
  const data=await call("show",{});
  expires=data.expires*1000;
  $("expiry").textContent=(data.hint?"Unverified bootstrap only":"Verified contact")+" · Expires "+new Date(expires).toLocaleTimeString();
  $("qr").src=data.image;
  $("code").value=data.code;
  $("invite").hidden=false;
});
action("hide",hide);
function reset() {
  $("join").disabled=true;
  $("review").textContent="";
  reviewed=null;
}
$("input").oninput=reset;
action("scan",async()=>{
  reset();
  const file=$("scan").files[0];
  if(!file || file.size>5000000) throw Error("Select an image under 5 MB.");
  if(!window.jsQR) await new Promise((ok,fail)=>{
    const script=document.createElement("script");
    script.onload=ok;script.onerror=()=>fail(Error("QR reader unavailable"));
    script.src="/jsQR.js";document.head.append(script);
  });
  const bitmap=await createImageBitmap(file);
  const canvas=document.createElement("canvas");
  const scale=Math.min(1,2000/Math.max(bitmap.width,bitmap.height));
  canvas.width=bitmap.width*scale;canvas.height=bitmap.height*scale;
  const ctx=canvas.getContext("2d");
  ctx.drawImage(bitmap,0,0,canvas.width,canvas.height);bitmap.close();
  const code=window.jsQR(ctx.getImageData(0,0,canvas.width,canvas.height).data,canvas.width,canvas.height);
  if(!code) throw Error("No QR code detected.");
  $("input").value=code.data;
},"onchange");
action("inspect",async()=>{
  reset();
  const code=$("input").value.trim();
  const contact=await call("inspect",{code});
  if(code!==$("input").value.trim()) return;
  $("review").textContent=describe(contact);
  reviewed=code;
  $("join").disabled=false;
});
action("join",async()=>{
  if(!reviewed || reviewed!==$("input").value.trim()) return;
  await call("join",{code:reviewed});
  reset();$("input").value="";
  message("Contact accepted. Requesting a fresh check…");
});
refresh();
