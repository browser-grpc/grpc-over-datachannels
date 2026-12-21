import {isIPv4} from "node:net";
import {readFileSync,statSync} from "node:fs";
import {homedir} from "node:os";
import {join} from "node:path";
import {X509Certificate} from "node:crypto";
import {policy} from "./policy.mjs";
import {check,endpoint,hash,createState} from "./directory.mjs";
import {profiles} from "./providers.mjs";
import {Mesh} from "./mesh.mjs";

export function configuration(env=process.env,defaults={}) {
  const c=policy(env,defaults);
  check(c.enabled,"Set GRPC_DC_MESH_ENABLED=1 to join a mesh");
  const value=name=>env["GRPC_DC_MESH_"+name];
  const mesh=value("ID") || "local";
  check(/^[a-zA-Z0-9_-][a-zA-Z0-9._-]{0,63}$/.test(mesh),"Invalid mesh ID");
  const host=value("BIND") || "127.0.0.1";
  const local=host.startsWith("127.");
  const port=Number(value("PORT")??3478);
  check(isIPv4(host) && Number.isInteger(port) && port>=0 && port<=65535,"Invalid mesh listener");
  const stun=(value("STUN")||"").split(",").filter(Boolean);
  const gateway=value("GATEWAY"),udp=value("UDP"),tcp=value("TCP"),tcpStun=value("TCP_STUN");
  check(stun.length<=4 && (c.discovery!=="stun" || stun.length),"Configure one to four STUN servers");
  for(const addr of [...stun,tcpStun,gateway,udp,tcp]) if(addr) endpoint(addr);
  if(["pcp","pmp"].includes(c.discovery)) check(gateway && c.advertise,"Router mapping requires a gateway and advertising consent");
  const secret=value("SECRET");
  if(c.privacy==="private") check(secret?.length>=32,"Set a random mesh secret of at least 32 bytes");
  let tls,certificate=Buffer.alloc(0);
  if(!local || value("CERT")) {
    check(value("CERT") && value("KEY"),"Non-loopback meshes require TLS");
    tls={cert:readFileSync(value("CERT")),key:readFileSync(value("KEY"))};
    certificate=hash(new X509Certificate(tls.cert).raw);
  }
  check(local || c.advertise,"External listeners require GRPC_DC_MESH_ADVERTISE=1");
  const relayEnv=Object.fromEntries(Object.entries(env).filter(([k])=>k.startsWith("GRPC_DC_RELAY_")));
  const target=value("TARGET");
  if(c.relay!=="off") check(c.advertise,"Relay mode requires explicit advertising consent");
  if(c.relay==="serve" || c.relay==="auto" && relayEnv.GRPC_DC_RELAY_SECRET)
    check(relayEnv.GRPC_DC_RELAY_SECRET?.length>=32,"Set a relay secret of at least 32 bytes");
  const providers=c.pool || c.reconnect?profiles(value("PROVIDERS"),c.pool?"listen":"dial"):new Map();
  if(c.pool) check(["auto","external"].includes(c.relay) && target,"Provider pool requires a relay target");
  if((c.pool || c.reconnect) && ["tcp","udp-tcp"].includes(c.transport))
    check(local,"Public mesh providers require TLS for streams");
  if(c.relay==="external" || c.relay==="auto" && target) {
    check(target && endpoint(target).host.startsWith("127."),"Relay target must be loopback");
    if(!c.pool) {
      check(relayEnv.GRPC_DC_RELAY_CREDENTIALS && relayEnv.GRPC_DC_RELAY_ADDR,
        "External relay requires an address and credential file");
      endpoint(relayEnv.GRPC_DC_RELAY_ADDR);
    }
  }
  for(const [key,field] of [["LIMIT","capacity"],["BYTES_PER_SECOND","bandwidth"],["PER_CREDENTIAL","perCredential"]]) {
    const name="GRPC_DC_RELAY_"+key;
    relayEnv[name]??=String(c[field]);
    c[field]=Number(relayEnv[name]);
  }
  check(Number.isInteger(c.capacity) && c.capacity>0 && c.capacity<=16000,"Invalid relay capacity");
  const follow=value("FOLLOW"),multiaddr=value("MULTIADDR"),dial=value("DIAL");
  if(c.reconnect) {
    check(/^[\w-]{59}$/.test(follow) && /^\/ip4\/[0-9.]+\/udp\/[0-9]+\/webrtc-direct\/certhash\/[\w-]+$/.test(multiaddr) &&
      endpoint(dial).host.startsWith("127.") && [...providers.values()].some(p=>p.dial),
      "Following a Direct service requires its public key, original multiaddr, dial credentials and local TCP address");
  }
  if(c.relay==="auto") check(target || relayEnv.GRPC_DC_RELAY_SECRET,"Set a relay target or a serving secret");
  return {...c,providers,follow,multiaddr,dial,sidecar:value("SIDECAR")||"direct_sidecar",host,port,mesh,local,secret,tls,certificate,stun,tcpStun,gateway,udp,tcp,relayEnv,target,
    binary:value("BINARY")||"dc-relay",dir:value("STATE")||join(homedir(),".grpc-dc","mesh",mesh),
    seeds:value("SEEDS"),identity:value("IDENTITY"),roster:value("ROSTER"),artifacts:value("ARTIFACTS")};
}

export async function openMesh(c,auto=true) {
  const state=createState(c.dir,c.mesh);
  const zk=c.privacy==="zk"?await (await import("./zk.mjs")).membership(c.mesh,state.id,c):null;
  const mesh=new Mesh(c,state,zk);
  await mesh.start(false);
  try {
    if(c.seeds) {
      const image=/[.]png$/i.test(c.seeds);
      const stat=statSync(c.seeds);
      check(stat.isFile() && stat.size<=(image?4000000:1048576),"Invalid seed file");
      const data=readFileSync(c.seeds);
      const codes=image?[(await import("./invite-media.mjs")).readQr(data)]:
        data.toString("utf8").split(/\s+/).filter(Boolean);
      check(codes.length>0 && codes.length<=c.maxPeers,"Check the number of seed invitations");
      for(const code of codes) await mesh.dir.bootstrap(code);
    }
    // Start the first round only after the pinned seed has been validated.
    mesh.auto=auto;
    if(auto) mesh.schedule(0);
    return mesh;
  } catch(err) {await mesh.close();throw err;}
}
