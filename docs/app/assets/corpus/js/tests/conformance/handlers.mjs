// Implement the upstream ConformanceService using generated message
// classes. The peer under test never sees the runner's expected results.
import { MuxConnectError } from "../../src/connectmux.js";

export function conformanceHandlers(messages, Any) {
  function info(ctx, requests, first = true) {
    const { requestType } = ctx.method;
    const typeUrl = "type.googleapis.com/connectrpc.conformance.v1." + requestType.name;
    const requestHeaders = first ? Object.entries(ctx.metadata).map(([name, v]) => new messages.Header({
      name, value: Array.isArray(v) ? v : [v],
    })) : [];
    return new messages.ConformancePayload_RequestInfo({
      requestHeaders,
      requests: requests.map(req => new Any({ typeUrl, value: requestType.encode(req) })),
    });
  }

  function prepare(ctx, request) {
    const def = request?.responseDefinition;
    for (const {name, value} of def?.responseHeaders ?? []) ctx.setHeaders({ [name]: value });
    for (const {name, value} of def?.responseTrailers ?? []) ctx.setTrailers({ [name]: value });
    return def;
  }

  function check(def, requestInfo) {
    if (!def?.error) return;
    const err = new MuxConnectError(def.error.message ?? "", def.error.code);
    err.details = def.error.details.map(d => ({type: d.typeUrl.split("/").pop(), value: d.value}));
    if (requestInfo) {
      err.details.push({
        type: "connectrpc.conformance.v1.ConformancePayload.RequestInfo",
        value: messages.ConformancePayload_RequestInfo.encode(requestInfo),
      });
    }
    throw err;
  }

  function response(ctx, data, requestInfo) {
    const payload = new messages.ConformancePayload({data, requestInfo});
    return new ctx.method.responseType({payload});
  }

  function single(ctx, requests) {
    const def = prepare(ctx, requests[0]);
    const requestInfo = info(ctx, requests);
    check(def, requestInfo);
    return response(ctx, def?.responseData, requestInfo);
  }

  async function* stream(ctx, input) {
    let def, full, index = 0;
    const requests = [];
    for await (const req of input) {
      if (full === undefined) {
        def = prepare(ctx, req);
        full = Boolean(req.fullDuplex);
      }
      if (!full) {
        requests.push(req);
        continue;
      }
      const data = def?.responseData[index];
      if (!data) {
        check(def, index === 0 ? info(ctx, [req]) : undefined);
        return;
      }
      yield response(ctx, data, info(ctx, [req], index++ === 0));
    }
    if (!full) {
      for (const data of def?.responseData ?? []) {
        yield response(ctx, data, index++ === 0 ? info(ctx, requests) : undefined);
      }
    }
    check(def, index === 0 ? info(ctx, requests) : undefined);
  }

  return {
    unary: (req, ctx) => single(ctx, [req]),
    idempotentUnary: (req, ctx) => single(ctx, [req]),
    serverStream: (req, ctx) => stream(ctx, [req]),
    async clientStream(input, ctx) {
      const requests = [];
      for await (const req of input) requests.push(req);
      return single(ctx, requests);
    },
    bidiStream: (input, ctx) => stream(ctx, input),
    unimplemented() { throw new MuxConnectError("unimplemented", 12); },
  };
}
