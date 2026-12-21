// Optional browser entry point. esbuild bundles the pinned Connect-Web,
// protobuf and generated runtime locally. No CDN or remote code loading.
import { createFileRegistry, fromBinary, toBinary, fromJson, toJson } from "@bufbuild/protobuf";
import { FileDescriptorSetSchema } from "@bufbuild/protobuf/wkt";
import { createClient } from "@connectrpc/connect";
import { createConnectTransport, createGrpcWebTransport } from "@connectrpc/connect-web";
import { ConnectMuxServer, MuxConnectError, connectFrameChannel } from "../js/src/connectmux.js";
import { memoryDataChannelPair } from "../js/src/loopback.js";

export function rpcMethods(descriptorSet) {
  const registry = createFileRegistry(fromBinary(FileDescriptorSetSchema, descriptorSet));
  const methods = new Map();
  for (const service of registry) {
    if (service.kind !== "service") continue;
    for (const m of service.methods) methods.set("/" + service.typeName + "/" + m.name, m);
  }
  return methods;
}

export function httpClient(methods, baseUrl, protocol = "connect") {
  const grpcWeb = protocol === "grpc-web";
  const transport = (grpcWeb ? createGrpcWebTransport : createConnectTransport)({baseUrl, useBinaryFormat:true});
  return async function* call(path, input, options = {}, json = false) {
    const method = methods.get(path);
    if (!method) throw new MuxConnectError("unknown method " + path, 12);
    const streamIn = ["client_streaming","bidi_streaming"].includes(method.methodKind);
    if (grpcWeb && streamIn) throw new MuxConnectError("gRPC-Web cannot stream requests", 12);
    async function* requests() {
      for await (const value of input) yield (json ? fromJson : fromBinary)(method.input, value);
    }
    const source = requests();
    let arg = source;
    if (!streamIn) {
      const first = await source.next();
      if (first.done) throw new MuxConnectError("missing request", 3);
      arg = first.value;
    }
    const result = createClient(method.parent, transport)[method.localName](arg, options);
    const encode = value => (json ? toJson : toBinary)(method.output, value);
    if (method.methodKind === "unary" || method.methodKind === "client_streaming") yield encode(await result);
    else for await (const value of result) yield encode(value);
  };
}

// Expose the same ordered message API as a Connect DataChannel so the
// generated JS client and every worker can independently choose HTTP.
export function httpDataChannel(descriptorSet, baseUrl, protocol) {
  const invoke = httpClient(rpcMethods(descriptorSet), baseUrl, protocol);
  const [client, server] = memoryDataChannelPair();
  const metadata = headers => Object.fromEntries([...headers].map(([k,v]) => [k,[v]]));
  new ConnectMuxServer(connectFrameChannel(server), ({path, input, signal, metadata: pairs, setHeaders, setTrailers}) => {
    const headers = new Headers(pairs);
    const timeout = Number(headers.get("connect-timeout-ms"));
    for (const name of ["content-type","connect-timeout-ms","connect-protocol-version"]) headers.delete(name);
    return invoke(path, input, {
      signal, headers, timeoutMs: timeout || undefined,
      onHeader: md => setHeaders(metadata(md)),
      onTrailer: md => setTrailers(metadata(md)),
    });
  });
  return client;
}

// The generated channels accept codecs with static encode/decode methods.
export function jsonCodec(schema) {
  return {
    encode: value => toBinary(schema, fromJson(schema, value)),
    decode: bytes => toJson(schema, fromBinary(schema, bytes)),
  };
}
