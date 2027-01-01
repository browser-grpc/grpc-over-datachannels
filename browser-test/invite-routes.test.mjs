import {EventEmitter} from "node:events";
import {StunMessage} from "../webrtc/js/stun.js";
import test from "node:test";
import assert from "node:assert/strict";
import {automatic} from "../examples/rendezvous/invite-server.mjs";
import {globalV6,acquire,monitor,upnpLease,gatewayInfo} from "../examples/rendezvous/routes.mjs";
import {encodeInvite,decodeInvite,now} from "../examples/rendezvous/invite.mjs";
import {replyHandler} from "../examples/rendezvous/prime.mjs";
import {answerCode} from "../examples/rendezvous/reply.mjs";

const port=4031,addr="11.20.0.2:4031",router={local:"192.168.1.2",gateway:"192.168.1.1"};
const descriptor={host:"11.20.0.2",port,iceUfrag:"abcdefgh",icePwd:"abcd1234".repeat(3),
  fingerprint:Array(32).fill("AF").join(":"),setup:"passive"};

test("a default route without src uses the kernel route to its own gateway",async()=>{
  const first="default via 192.168.1.1 dev eth0";
  const other="default via 10.1.2.1 dev eth1 src 10.1.2.3 metric 500";
  const connected="192.168.1.1 dev eth0 src 192.168.1.2 uid 1000\n    cache";
  const calls=[];
  const invoke=async(command,args,options)=>{
    assert.equal(command,"ip");
    assert.equal(options.timeout,2000);
    calls.push(args.join(" "));
    return {stdout:args[1]==="show"?first+"\n"+other:connected};
  };
  assert.deepEqual(await gatewayInfo(undefined,invoke),router);
  assert.deepEqual(calls,["route show default","route get 192.168.1.1"]);
  assert.deepEqual(await gatewayInfo(router.gateway,invoke),router);
  assert.equal(calls.at(-1),"route get 192.168.1.1");
  const cached=async()=>({stdout:first+" src 192.168.1.2\n"+other});
  assert.deepEqual(await gatewayInfo(undefined,cached),router);
});

test("invitation routes require an attached private gateway and matching source",async()=>{
  const first="default via 192.168.1.1 dev eth0";
  for(const answer of ["192.168.1.1 via 10.0.0.1 dev eth0 src 10.0.0.2",
    "192.168.1.1 dev eth1 src 10.0.0.2","192.168.1.1 dev eth0 src 203.0.113.4",
    "192.168.1.1 dev eth0",""]) {
    const invoke=async(_,args)=>({stdout:args[1]==="show"?first:answer});
    await assert.rejects(gatewayInfo(undefined,invoke),/No local IPv4 gateway/);
  }
  await assert.rejects(gatewayInfo("203.0.113.1",assert.fail),/private IPv4 gateway/);
  await assert.rejects(gatewayInfo(router.gateway,async()=>({stdout:
    "192.168.1.1 via 10.0.0.1 dev eth0 src 10.0.0.2"})),/No local IPv4 gateway/);
});

test("explicit endpoints win and IPv6 fits one short invitation",async()=>{
  assert.deepEqual(await automatic({DIRECT_AUTO:"1",DIRECT_PUBLIC:addr}),{external:addr});
  assert.deepEqual(await automatic({DIRECT_AUTO:"1",DIRECT_STUN:addr}),{servers:[addr],router:undefined});
  const host="2001:1abc:2222:3333:4444:5555:6666:7777";
  for(const ip of ["::1","fe80::1","fc01::","2001:db8::1","::ffff:10.0.0.1"])
    assert.equal(globalV6(ip),false);
  assert.deepEqual(await automatic({DIRECT_IPV6:host}),{address:host});
  const input={...descriptor,host,port:65535};
  const code=encodeInvite(input,now()+600);
  assert.ok(code.length<=160);
  assert.deepEqual(decodeInvite(code).descriptor,input);
  assert.throws(()=>decodeInvite(code.replace(host,"fe80::1")));
});

for(const method of ["pcp","pmp","upnp"]) test(method+" lease acquisition, refresh and release",async()=>{
  const calls=[];
  const run=async ttl=>{calls.push(ttl);return {addr,ttl};};
  const route=await acquire({router,port,servers:[],mechanisms:[method],
    mapper:({discovery},protocol,bound,nonce,ttl)=>{
      assert.equal(discovery,method);
      assert.equal(protocol,"udp");
      assert.equal(bound,port);
      assert.equal(nonce.length,12);
      return run(ttl);
    },upnp:async()=>run});
  assert.equal(route.method,method);
  assert.equal(await route.refresh(),addr);
  await route.release();
  assert.deepEqual(calls,[120,120,0]);
});

test("release nonpublic mapping, fall back to STUN, invalidate a changed address",async()=>{
  const calls=[];
  let checks=0;
  const route=await acquire({router,port,servers:[addr],mechanisms:["pcp"],
    mapper:async(...args)=>{const ttl=args.at(-1);calls.push(ttl);return {addr:"100.64.0.5:4031",ttl};},
    stun:async()=>checks++? "11.20.0.3:4031":addr});
  assert.deepEqual(calls,[120,0]);
  assert.equal(route.method,"stun");
  await new Promise(resolve=>{
    const stop=monitor({...route,delay:1},()=>void stop().then(resolve));
  });
  assert.equal(checks,2);
});
test("UPnP checks the gateway and rejects upstream NAT before requesting a lease",async()=>{
  const desc="desc: http://192.168.1.1:5000/router.xml";
  await assert.rejects(upnpLease(router,port,async()=>desc.replace("1.1:","1.3:")),/matching/);
  await assert.rejects(upnpLease(router,port,async args=>args.includes("-m")?desc:
    "ExternalIPAddress = 100.64.0.2"),/public/);
  const calls=[];
  const lease=await upnpLease(router,port,async args=>{
    calls.push(args);
    if(args.includes("-m")) return desc;
    if(args.includes("-s")) return "ExternalIPAddress = 11.20.0.2";
    if(args.includes("-a")) return "external 11.20.0.2:4031 UDP is redirected to internal 192.168.1.2:4031";
  });
  assert.equal((await lease(120)).addr,addr);
  await lease(0);
  assert.deepEqual(calls.at(-1).slice(-3),["-d","4031","UDP"]);
});

test("a return code is short lived, bound to the invite and usable once",async()=>{
  const invite={descriptor,expires:now()+60},packets=[];
  const socket=new EventEmitter();
  socket.send=(data,port,address,cb)=>{packets.push([data.readUInt16BE(0),port,address]);cb();};
  const accept=replyHandler(socket,invite,async()=>{});
  const text=await answerCode(invite,"11.20.1.2",43001);
  await assert.rejects(accept(text.replace("43001","43002")));
  await assert.rejects(accept(await answerCode(invite,"192.168.1.5",43001)));
  const old={descriptor,expires:now()-1};
  await assert.rejects(replyHandler(socket,old)(await answerCode(old,"11.20.1.2",43001)));
  assert.equal(packets.length,0);
  await accept(text);
  await assert.rejects(accept(text));
  assert.deepEqual(packets,Array(6).fill([17,43001,"11.20.1.2"]));
});

test("setup retries transient failures, respects cancellation and never requests TURN",async()=>{
  const {connectInvite}=await import("../examples/rendezvous/direct-link.mjs");
  const text=encodeInvite(descriptor,now()+600);
  const failed=()=>{throw Object.assign(Error("test loss"),{routeFailure:"timeout"});};
  let calls=0;
  const link=await connectInvite(text,{retries:1,two:true,seconds:180,open:async(_,opts)=>{
    assert.equal(opts.timeoutMs,180000);
    assert.match(opts.iceServers[0].urls,/^stun:/);
    if(!calls++) failed();
    return {peer:{close(){}},dataChannel:{}};
  }});
  link.close();
  assert.equal(calls,2);
  await assert.rejects(connectInvite(text,{two:true,stun:"turn:example.org:3478"}),/STUN/);
  await assert.rejects(connectInvite(text,{seconds:301}),/seconds/);
  const control=new AbortController();
  await assert.rejects(connectInvite(text,{signal:control.signal,open:async(_,opts)=>{
    assert.deepEqual(opts.iceServers,[]);
    control.abort();
    failed();
  }}));
  await assert.rejects(connectInvite(text,{open:async()=>{throw Error("invalid descriptor");}}),/invalid descriptor/);
});

test("a brief network pause preserves the connection and a closed channel redials once",async()=>{
  const {watchLink}=await import("../examples/rendezvous/direct-link.mjs");
  const peer=new EventTarget(),dataChannel=new EventTarget();
  let lost=0;
  const detach=watchLink({peer,dataChannel},()=>lost++,10);
  try {
    for(const state of ["disconnected","connected"]) {
      peer.connectionState=state;
      peer.dispatchEvent(new Event("connectionstatechange"));
    }
    await new Promise(resolve=>setTimeout(resolve,25));
    assert.equal(lost,0);
    dataChannel.dispatchEvent(new Event("close"));
    peer.connectionState="failed";
    peer.dispatchEvent(new Event("connectionstatechange"));
    assert.equal(lost,1);
  } finally {detach();}
});

test("a home Ethernet candidate does not suppress a later hotspot return code",async()=>{
  const {connectInvite}=await import("../examples/rendezvous/direct-link.mjs");
  const text=encodeInvite(descriptor,now()+600);
  const sent=[];
  const link=await connectInvite(text,{two:true,onCandidate:(_,c)=>sent.push(c.address),
    open:async(_,opts)=>{
      const udp={type:"srflx",protocol:"udp",port:45001};
      for(const address of [descriptor.host,"11.20.1.2","11.20.1.3"]) opts.onCandidate({...udp,address});
      return {peer:{close(){}},dataChannel:{}};
    }});
  link.close();
  assert.deepEqual(sent,["11.20.1.2"]);
});

test("paced priming stops only on an authenticated ICE check from the expected peer",async()=>{
  const socket=new EventEmitter(),delays=[];
  const invite={descriptor,expires:now()+60};
  let sent=0;
  socket.send=(data,port,address,cb)=>{
    ++sent;
    const request=new StunMessage(1);
    const signed=request.encode(descriptor.icePwd);
    if(sent===1) {
      socket.emit("message",signed,{address,port:port+1});
      socket.emit("message",request.encode("unrelated"),{address,port});
    } else socket.emit("message",signed,{address,port});
    cb();
  };
  const accept=replyHandler(socket,invite,async ms=>{delays.push(ms);});
  await accept(await answerCode(invite,"11.20.1.2",43001));
  assert.equal(sent,2);
  assert.deepEqual(delays.slice(0,2),[25,80]);
  assert.equal(socket.listenerCount("message")+socket.listenerCount("close"),0);
});

test("port advice never promises connectivity based on a single mapping",async()=>{
  const {portAdvice}=await import("../examples/rendezvous/port-check.mjs");
  assert.match(portAdvice({addresses:1,ports:1}),/successful connection/);
  assert.match(portAdvice({addresses:1,ports:2}),/wrong port/);
  assert.match(portAdvice({addresses:2,ports:1}),/wrong port/);
  assert.match(portAdvice({addresses:0,ports:0}),/No public IPv4/);
});

test("a dual invitation shares a pin and tries IPv6, IPv4, then consented return and TURN",async()=>{
  const {connectInvite}=await import("../examples/rendezvous/direct-link.mjs");
  const {encodeDual}=await import("../examples/rendezvous/invite.mjs");
  const v6={...descriptor,host:"2001:db9::1",port:4567};
  const code=encodeDual(v6,descriptor,now()+300);
  const parsed=decodeInvite(code);
  assert.deepEqual(parsed.ipv6,v6);
  assert.deepEqual(parsed.descriptor,descriptor);
  assert.throws(()=>encodeDual({...v6,icePwd:"x".repeat(24)},descriptor,now()+300));
  assert.throws(()=>decodeInvite(code+"?token=hidden"));
  assert.throws(()=>decodeInvite(code.replace(v6.host,"bad")));
  const order=[],turn=[{urls:"turn:127.0.0.1:3478"}];
  const fail=()=>{throw Object.assign(Error("unreachable"),{routeFailure:"timeout"});};
  const link=await connectInvite(code,{two:true,turn,retries:0,onAttempt:(_,ms,name)=>order.push(name),
    open:async(d,opts)=>{
      assert.equal(d.fingerprint,descriptor.fingerprint);
      if(d.host===v6.host) assert.equal(opts.timeoutMs,1200);
      if(opts.iceTransportPolicy!=="relay") {
        assert.ok(opts.iceServers.every(s=>s.urls.startsWith("stun:")));
        fail();
      }
      assert.deepEqual(opts.iceServers,turn);
      return {peer:{close(){}},dataChannel:{}};
    }});
  assert.equal(link.route,"TURN");
  assert.deepEqual(order,["IPv6","IPv4","return","TURN"]);
  link.close();
  order.length=0;
  await assert.rejects(connectInvite(code,{retries:0,onAttempt:(_,ms,name)=>order.push(name),open:fail}));
  assert.deepEqual(order,["IPv6","IPv4"]);
  await assert.rejects(connectInvite(code,{turn:[{urls:"stun:127.0.0.1:3478"}]}),/TURN settings/);
});

test("LAN IPv6 fixture leases only an absent same-prefix Mac host route and restores it",async()=>{
  const {leaseLanRoute}=await import("./invite-mac.mjs");
  const host="2001:db9::1",address="2001:db9::2";
  const probe={address,report:{toServer:12,returnRoute:{sameInterface:true}}};
  let present=false,via=true;
  const changes=[];
  function run(file,args) {
    if(file==="ip") return JSON.stringify(args.includes("get")?
      [{dev:"eth0",gateway:via?"fe80::1":undefined}]:present?[{}]:[]);
    assert.equal(file,"nmcli");
    assert.deepEqual(args.slice(0,3),["device","modify","eth0"]);
    assert.equal(args[4],address+"/128");
    changes.push(args[3]);
    present=args[3]==="+ipv6.routes";
    via=!present;
  }
  assert.throws(()=>leaseLanRoute(host,{...probe,address:"2001:db9:1::1"},run));
  present=true;
  assert.throws(()=>leaseLanRoute(host,probe,run),/existing/);
  via=false;
  assert.equal(leaseLanRoute(host,probe,run),undefined);
  assert.deepEqual(changes,[]);
  present=false;via=true;
  const restore=leaseLanRoute(host,probe,run);
  assert.ok(present);
  restore();restore();
  assert.deepEqual(changes,["+ipv6.routes","-ipv6.routes"]);
  assert.throws(()=>leaseLanRoute(host,probe,(file,args)=>{
    const result=run(file,args);
    via=true;
    return result;
  }),/did not take effect/);
  assert.equal(present,false);
});
