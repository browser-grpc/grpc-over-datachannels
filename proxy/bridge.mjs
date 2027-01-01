// TCP <-> DataChannel proxy: translates official gRPC (HTTP/2 over
// TCP, as spoken by grpc-java/grpc-go) to the grpc-dc frame wire
// (HEADERS/DATA/TRAILERS over one DataChannel), in both directions:
//
//   http2-to-dc : HTTP/2 server; each HTTP/2 stream becomes a grpc-dc
//                 stream on the given endpoint (we are the client).
//   dc-to-http2 : grpc-dc server endpoint; each call becomes an HTTP/2
//                 client stream to the official gRPC server.
//
// Translation (per message): strip/add the 5-byte gRPC length-prefix
// (1-byte compression flag + 4-byte length); :path <-> HEADERS path;
// grpc-status/grpc-message <-> TRAILERS status.
//
// The HTTP/2 hop handles length prefixes and compression. Only decoded
// protobuf messages cross the DataChannel. Both paths use the same Node
// adapters as standalone applications.
import http2 from "node:http2";
import { Duplex } from "node:stream";
import { spawn } from "node:child_process";
import { Endpoint, FrameType, StatusCode, StatusError, StatusName, encodeFrame } from "../js/index.js";
import {
  checkAnonymousMetadata, formatTraceparent, headersFrame, parseTraceparent, traceEnd, traceStart,
} from "../js/src/codec.js";
import { FrameBudget } from "../js/src/flow.js";
import { Http2DataChannel } from "../js/src/http2.js";
import { StreamDataChannel } from "../js/src/stdio.js";
import { LpmParser, grpcMessageEncode, lpm, lpmCompressed, metadataFields } from "../js/src/http2_frames.js";

// Existing callers of the bridge also import its framing helpers.
export { LpmParser, grpcMessageEncode, grpcMessageDecode, lpm, lpmCompressed } from "../js/src/http2_frames.js";

function trace(msg) {
  if (process.env.GRPC_DC_BRIDGE_TRACE) console.error("[bridge-trace] " + msg);
}

function startSpan(path,metadata) {
  const span = checkAnonymousMetadata(path,metadata) ? null
    : traceStart("proxy",path,parseTraceparent(metadata.traceparent));
  if (span) metadata.traceparent = formatTraceparent(span.traceId,span.spanId,span.sampled);
  return span;
}

function asStatus(error) {
  return error instanceof StatusError ? error : StatusError.internal(error?.message ?? String(error));
}

function wireStatus(status) {
  const out = {"grpc-status": String(status.code), ...metadataFields(status.trailers)};
  const message = status.statusMessage ?? status.message;
  if (message) out["grpc-message"] = grpcMessageEncode(message);
  return out;
}

// Respect Node's writable high-water mark. Always remove the losing
// listeners and wake a blocked response pump on peer cancellation.
function drain(stream) {
  if (!stream.writableNeedDrain || stream.destroyed || stream.closed) return;
  return new Promise(resolve => {
    const events = ["drain","close","aborted","error"];
    const done = () => {
      for (const name of events) stream.off(name,done);
      resolve();
    };
    for (const name of events) stream.once(name,done);
  });
}

const response = {
  ":status":200,
  "content-type":"application/grpc",
  "grpc-accept-encoding":"gzip,identity",
};

// Direction 1: HTTP/2 server -> grpc-dc client endpoint.
export function serveHttp2ToDc({port, endpoint, host = "127.0.0.1", tls = null}) {
  const server = tls ? http2.createSecureServer({...tls,allowHTTP1:false}) : http2.createServer();
  const budget = new FrameBudget();
  server.on("stream", (stream,headers) => {
    const path = headers[":path"];
    const metadata = metadataFields(headers);
    let id, input;
    try {
      [id,input] = endpoint.openStream();
    } catch (error) {
      stream.on("error",() => {});
      stream.respond({...response, ...wireStatus(asStatus(error))},{endStream:true});
      return;
    }
    trace("HTTP/2 open dc-id=" + id + " path=" + path);
    const parser = new LpmParser(headers["grpc-encoding"] ?? "identity",budget);
    let span = null, sent = false, finished = false, trailers;
    let frame = lpm;
    const respond = fields => {
      if (stream.headersSent) return;
      const outgoing = metadataFields(fields);
      if (outgoing["grpc-encoding"] === "gzip") frame = lpmCompressed;
      stream.respond({...response,...outgoing},{waitForTrailers:true});
    };

    // A single owner releases the parser, trace and upstream call. A local
    // parse error after HEADERS must reset the peer, even after HALF_CLOSE.
    function finish(status, disconnected = false) {
      if (finished) return;
      finished = true;
      parser.close();
      if (input.ended) input.discard();
      else if (sent) endpoint.cancelStream(id,status);
      else endpoint.closeStream(id);
      traceEnd("proxy",path,span,StatusName[status.code] ?? "UNKNOWN");
      if (disconnected || stream.destroyed || stream.closed) return;
      try {
        respond();
        trailers = wireStatus(status);
        stream.end();
      } catch { stream.destroy(); }
    }
    const cancel = () => finish(new StatusError(StatusCode.CANCELLED,"HTTP/2 peer closed"),true);
    stream.on("aborted",cancel);
    stream.on("error",cancel);
    stream.on("close",cancel);
    stream.on("wantTrailers",() => {
      if (trailers && !stream.destroyed && !stream.closed) {
        try { stream.sendTrailers(trailers); } catch { stream.destroy(); }
      }
    });

    async function open() {
      if (sent || finished) return;
      // grpc-java can signal per-message compression with just the first
      // flag. Preserve that evidence in the initial metadata for interop.
      if (parser.sawCompressed) metadata["grpc-encoding"] ??= "gzip";
      sent = true;
      await endpoint.sendFrame(headersFrame(id,path,metadata),input);
    }
    async function upload() {
      // Async iteration pauses the HTTP/2 body when the DC is congested.
      // An early response still needs a writable stream for its trailers.
      for await (const chunk of stream.iterator({destroyOnReturn:false})) {
        if (finished) return;
        for (const payload of parser.messages(chunk)) {
          await open();
          if (finished || input.ended) return;
          trace("dc DATA id=" + id + " bytes=" + payload.length);
          await endpoint.sendFrame(encodeFrame(FrameType.DATA,id,payload),input);
        }
      }
      if (finished) return;
      parser.end();
      await open();
      await endpoint.sendFrame(encodeFrame(FrameType.HALF_CLOSE,id),input);
    }
    async function download() {
      for await (const event of input) {
        if (finished) return;
        trace("dc " + event.kind + " id=" + id);
        if (event.kind === "headers") respond(event.headers.metadata);
        else if (event.kind === "data") {
          respond();
          if (!stream.write(frame(event.payload))) await drain(stream);
        } else if (event.status) return finish(event.status);
      }
      finish(StatusError.unavailable("data channel closed"));
    }
    try { span = startSpan(path,metadata); }
    catch (error) { finish(asStatus(error)); return; }
    upload().catch(error => {
      // Preserve the proxy's existing UNIMPLEMENTED status on gzip decode
      // errors. Standalone HTTP/2 clients get the detailed parser status.
      finish(error instanceof StatusError && error.cause
        ? StatusError.unimplemented(error.statusMessage) : asStatus(error));
    });
    download().catch(error => finish(asStatus(error)));
  });
  return new Promise((resolve,reject) => {
    server.once("error",reject);
    server.listen(port,host,() => resolve(server));
  });
}

// Direction 2: grpc-dc server endpoint -> HTTP/2 client. Endpoint performs
// only routing and flow control, leaving one trace span for the proxy hop.
export function serveDcToHttp2({grpcAuthority,endpoint}) {
  const dc = new Http2DataChannel(grpcAuthority);
  const upstream = new Endpoint(dc);
  // When a plugin's stdio reaches EOF the session must not keep the
  // process alive. Detach if the HTTP/2 leg closes first.
  const peer = endpoint.dataChannel;
  const close = () => dc.close();
  peer.addEventListener?.("close",close);
  peer.addEventListener?.("error",close);
  dc.addEventListener("close",() => {
    peer.removeEventListener?.("close",close);
    peer.removeEventListener?.("error",close);
  },{once:true});
  if (peer.readyState === "closed") close();

  endpoint.dispatcher = async (path,headers,input,sink) => {
    const metadata = {...headers.metadata};
    const span = startSpan(path,metadata);
    let status = "OK";
    try {
      return await forward(path,metadata,input,sink);
    } catch (error) {
      status = StatusName[error?.code] ?? "INTERNAL";
      throw error;
    } finally {
      traceEnd("proxy",path,span,status);
    }
  };

  async function forward(path,metadata,input,sink) {
    const [id,reply] = upstream.openStream();
    const cancel = error => upstream.cancelStream(id,error);
    const detach = input.onEnd(cancel);
    async function upload() {
      await upstream.sendFrame(headersFrame(id,path,metadata),reply);
      for await (const event of input) {
        if (reply.ended) return;
        if (event.kind === "data")
          await upstream.sendFrame(encodeFrame(FrameType.DATA,id,event.payload),reply);
        else if (event.kind === "half-close") {
          await upstream.sendFrame(encodeFrame(FrameType.HALF_CLOSE,id),reply);
          return;
        }
      }
    }
    // A server may reject the call before the client finishes sending.
    // Returning settles the outer dispatcher and wakes its input reader.
    // Let the current DC batch finish before opening the HTTP/2 stream.
    // A coalesced RST ends reply immediately, so sendFrame can skip the
    // request entirely instead of forwarding headers followed by a reset.
    Promise.resolve().then(upload).catch(error => cancel(asStatus(error)));
    try {
      for await (const event of reply) {
        if (event.kind === "headers") await sink.sendHeaders(event.headers.metadata);
        else if (event.kind === "data") await sink.sendData(event.payload);
        else if (event.status) {
          if (event.status.code) throw event.status;
          return {trailers:event.status.trailers};
        }
      }
      throw StatusError.unavailable("HTTP/2 stream closed");
    } finally {
      detach();
      cancel();
      reply.discard();
    }
  }
  return dc.session;
}

// Keep the historical two-stream constructor around the shared IPC adapter.
export class StdioChannel extends StreamDataChannel {
  constructor(input,output) {
    super(Duplex.from({readable:input,writable:output}));
    this.output = output;
  }
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function arg(name, fallback = null) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : fallback;
}

async function main() {
  const mode = process.argv[2];
  if (mode === "http2-to-dc") {
    const cmd = arg("--target-cmd");
    if (!cmd) throw new Error("--target-cmd required");
    const proc = spawn(cmd, {
      shell: true,
      detached: true,
      stdio: ["pipe", "pipe", "inherit"],
    });
    // The bridge owns the target: when the bridge dies (test cleanup
    // kills it), the target must not outlive it holding inherited
    // stdio pipes open. The target runs via a shell, so kill the
    // whole process group.
    const killTarget = () => {
      try {
        process.kill(-proc.pid, "SIGKILL");
      } catch {
        try {
          proc.kill("SIGKILL");
        } catch {
          /* already gone */
        }
      }
    };
    process.on("exit", killTarget);
    process.on("SIGTERM", () => {
      killTarget();
      process.exit(143);
    });
    process.on("SIGINT", () => {
      killTarget();
      process.exit(130);
    });
    const channel = new StdioChannel(proc.stdout, proc.stdin);
    const endpoint = new Endpoint(channel);
    const port = Number(arg("--port", "50051"));
    await serveHttp2ToDc({ port, endpoint });
    console.error(`bridge http2-to-dc listening on ${port}`);
  } else if (mode === "dc-to-http2") {
    const grpcAuthority = arg("--grpc", "127.0.0.1:50051");
    const channel = new StdioChannel(process.stdin, process.stdout);
    const endpoint = new Endpoint(channel, { parity: "even" });
    serveDcToHttp2({ grpcAuthority, endpoint });
    console.error(`bridge dc-to-http2 -> ${grpcAuthority}`);
  } else {
    console.error("usage: bridge.mjs http2-to-dc --port N --target-cmd CMD");
    console.error("       bridge.mjs dc-to-http2 --grpc HOST:PORT   (stdio = datachannel)");
    process.exit(2);
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
