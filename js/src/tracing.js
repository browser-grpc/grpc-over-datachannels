// Optional adapters. Context is explicit, never shared between peers or records.
import {
  asTraceParent, checkAnonymousMetadata, formatTraceparent, parseTraceparent,
  StatusCode, StatusError, StatusName, traceEnd, traceStart,
} from "./codec.js";

function header(ctx) {
  return formatTraceparent(ctx.traceId, ctx.spanId, ctx.sampled);
}

async function observed(kind, path, parent, run) {
  const ctx = traceStart(kind, path, asTraceParent(parent));
  let status = "OK";
  try {
    return await run(ctx);
  } catch (err) {
    status = err?.name === "AbortError" ? "CANCELLED" : StatusName[err?.code] ?? "UNKNOWN";
    throw err;
  } finally {
    traceEnd(kind, path, ctx, status);
  }
}

// Pass as Peer.create({ traceStep: peerTrace(root) }). No trace IDs or
// connection details are added to ICE, DTLS, TURN or signaling messages.
export function peerTrace(parent) {
  return path => {
    const ctx = traceStart("transport", path, asTraceParent(parent));
    return status => traceEnd("transport", path, ctx, status);
  };
}

// Both KafkaClient and KafkaNativeClient accept the same ProduceRequest.
// Copy the records before replacing stale trace context. Never use topic
// names, record keys or content as span labels.
export function produceWithTrace(client, request, parent, options = {}) {
  const path = "/grpcdc.kafka.v1.Kafka/Produce";
  if (checkAnonymousMetadata(path, options.metadata)) {
    throw new StatusError(StatusCode.PERMISSION_DENIED, "cannot trace an anonymous produce");
  }
  return observed("producer", "/kafka.Record/Produce", parent, ctx => {
    if (!ctx) return client.produce(request, options);
    const traceparent = header(ctx);
    const records = request.records.map(record => ({
      ...record,
      headers: [
        ...(record.headers ?? []).filter(h => h.key.toLowerCase() !== "traceparent"),
        { key: "traceparent", value: new TextEncoder().encode(traceparent), unknownFields: new Uint8Array() },
      ],
    }));
    // The native binding calls request.constructor.encode. Preserve the
    // generated class and unknown fields without modifying the caller.
    const traced = Object.assign(Object.create(Object.getPrototypeOf(request)), request, { records });
    return client.produce(traced, {
      ...options, metadata: { ...options.metadata, traceparent },
    });
  });
}

// Wrap the actual handling of one FetchedRecord, including awaited RPCs.
export function consumeWithTrace(record, run) {
  const headers = (record.headers ?? []).filter(h => h.key.toLowerCase() === "traceparent");
  const value = headers.length === 1 ? headers[0].value : null;
  const parent = value instanceof Uint8Array && value.length <= 512
    ? parseTraceparent(new TextDecoder().decode(value)) : null;
  return observed("consumer", "/kafka.Record/Consume", parent, run);
}

// Connect-ES accepts Headers. The path is required so private RPCs cannot
// accidentally inherit an authenticated workflow's context.
export function connectTraceHeaders(path, parent, headers) {
  const out = new Headers(headers);
  if (!checkAnonymousMetadata(path, Object.fromEntries(out)) && parent) {
    out.set("traceparent", header(parent));
  }
  return out;
}

export function handleConnectTrace(path, headers, run) {
  const metadata = Object.fromEntries(new Headers(headers));
  if (checkAnonymousMetadata(path, metadata)) return run(null);
  return observed("server", path, parseTraceparent(metadata.traceparent), run);
}
