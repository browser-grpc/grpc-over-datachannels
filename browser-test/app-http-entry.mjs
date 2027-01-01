// Pinned in the browser-test lockfile. The WebSocket wire helpers are
// internal Connect APIs, so update these with the matching browser client.
import {connectNodeAdapter, createGrpcTransport} from "@connectrpc/connect-node";
import {dcs1Listener,confirm,grpcTransport} from "./dcs1-node.mjs";
import {digest,subprotocol,wsBody,wsPayload} from "./dcs1-web.mjs";
import {fromJson, toJson, fromBinary, toBinary} from "@bufbuild/protobuf";
import {ConnectError, createClient} from "@connectrpc/connect";
import {serializeMessage, deserializeMessage, subprotocolProto, subprotocolJson, queryParamTimeoutMs}
  from "@connectrpc/connect/protocol-connect-websocket";
import {WebSocketServer} from "ws";
import {on} from "node:events";

function error(err) {
  return new ConnectError(err.message, Number.isInteger(err.code) ? err.code : 13);
}

export function grpcClient(methods, baseUrl, schema) {
  const transport = schema ? grpcTransport(baseUrl,schema) : createGrpcTransport({baseUrl, httpVersion:"2"});
  return async function* (path, requests, opts) {
    const m = methods.get(path);
    const call = createClient(m.parent, transport)[m.localName];
    const input = requests.map(v => fromJson(m.input, v));
    const out = call(m.methodKind.startsWith("client") || m.methodKind.startsWith("bidi")
      ? (async function* () { yield* input; })() : input[0], opts);
    if (m.methodKind === "unary" || m.methodKind === "client_streaming") yield toJson(m.output, await out);
    else for await (const v of out) yield toJson(m.output, v);
  };
}

export function adapter(methods, dispatch, schema) {
  function routes(router) {
    const services = new Map();
    for (const [path,m] of methods) {
      if (!services.has(m.parent)) services.set(m.parent, Object.create(null));
      async function* invoke(input, ctx) {
        async function* requests() {
          if (m.methodKind === "unary" || m.methodKind === "server_streaming") yield toJson(m.input, input);
          else for await (const item of input) yield toJson(m.input, item);
        }
        try {
          for await (const reply of dispatch(path, requests(), {
            metadata:Object.fromEntries(ctx.requestHeader), signal:ctx.signal,
          })) yield fromJson(m.output, reply);
        } catch (err) { throw error(err); }
      }
      services.get(m.parent)[m.localName] = m.methodKind === "unary" || m.methodKind === "client_streaming"
        ? async (...args) => { for await (const reply of invoke(...args)) return reply; }
        : invoke;
    }
    for (const [service,handlers] of services) router.service(service,handlers);
  }
  const standard=connectNodeAdapter({routes});
  return schema ? dcs1Listener(routes,schema,standard) : standard;
}

// Exactly one request stream per socket. Read incrementally, including
// the client's half-close. TCP flow control bounds the incoming queue.
export function enableSockets(server, methods, dispatch, accepts, schema) {
  const protocols=[subprotocolProto,subprotocolJson];
  if(schema) protocols.push(subprotocol);
  const sockets = new WebSocketServer({noServer:true, maxPayload:16*1024*1024+1,
    handleProtocols: p => protocols.find(v => p.has(v)) || false});
  server.on("upgrade",(req,socket,head)=>{
    if (!URL.canParse(req.url,"http://localhost")) return socket.destroy();
    const url = new URL(req.url, "http://localhost");
    const m = methods.get(url.pathname);
    if (!accepts(req) || !m || !["client_streaming","bidi_streaming"].includes(m.methodKind)) {
      socket.destroy();
      return;
    }
    sockets.handleUpgrade(req,socket,head,ws=>{
      if(!protocols.includes(ws.protocol)) return ws.close(1002);
      const abort = new AbortController();
      ws.on("error",()=>abort.abort());
      ws.on("close",()=>abort.abort());
      const limit = Number(url.searchParams.get(queryParamTimeoutMs));
      const timer = setTimeout(()=>{ abort.abort(); ws.terminate(); },limit>0 ? Math.min(limit,300000) : 300000);
      serve(ws,m,url.pathname,dispatch,abort.signal,ws.protocol===subprotocol ? schema : undefined).catch(()=>ws.terminate()).finally(()=>clearTimeout(timer));
    });
  });
}

async function serve(ws,m,path,dispatch,signal,schema) {
  const options = {useBinaryFormat:!!schema || ws.protocol===subprotocolProto};
  const messages = on(ws,"message",{signal,highWaterMark:16,lowWaterMark:4});
  const send = (type,value) => new Promise((resolve,reject)=>{
    const data = schema && type==="body"
      ? wsBody(schema.toStruct(path,false,toBinary(m.output,value)))
      : serializeMessage({type,value},m.output,options);
    ws.send(data,err=>err ? reject(err) : resolve());
  });
  const read = async () => {
    const {value:[bytes,binary]} = await messages.next();
    if (schema && binary) {
      const pb=schema.toProtobuf(path,true,wsPayload(bytes));
      return {type:"body",value:fromBinary(m.input,pb)};
    }
    return deserializeMessage(binary ? bytes : bytes.toString(),m.input,options);
  };
  async function* requests() {
    while (true) {
      const msg = await read();
      if (msg?.type==="end" && msg.value === undefined) return;
      if (msg?.type!=="body") throw new ConnectError("Expected request",3);
      yield toJson(m.input,msg.value);
    }
  }
  try {
    const first = await read();
    if (first?.type!=="metadata") throw new ConnectError("Expected metadata",3);
    const response=new Headers();
    if (schema) {
      const id=schema.schemaId(path);
      confirm(first.value,id);
      response.set(digest,id);
    }
    await send("metadata",response);
    for await (const reply of dispatch(path, requests(), {metadata:Object.fromEntries(first.value),signal})) {
      await send("body",fromJson(m.output,reply));
    }
    await send("end",{metadata:new Headers()});
  } catch (err) {
    if (!signal.aborted) await send("end",{metadata:new Headers(),error:error(err)});
  } finally {
    await messages.return();
    ws.close();
  }
}
