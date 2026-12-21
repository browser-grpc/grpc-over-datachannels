// Shared runner logic for Node and real browser clients.
import { MuxConnectError } from "../../src/connectmux.js";

function headers(metadata) {
  return Object.entries(metadata).map(([name, v]) => ({ name, value: Array.isArray(v) ? v : [v] }));
}

function metadata(entries = []) {
  const md = Object.create(null);
  for (const { name, value } of entries) (md[name.toLowerCase()] ??= []).push(...value);
  return md;
}

export async function exercise(req, client, messages) {
  const name = req.method || ["", "Unary", "ClientStream", "ServerStream", "BidiStream", "BidiStream"][req.streamType];
  if (req.service && req.service !== "connectrpc.conformance.v1.ConformanceService") {
    throw new Error("unknown conformance service");
  }
  const method = name[0].toLowerCase() + name.slice(1);
  const inputName = name + "Request";
  const input = req.requestMessages.map(any => {
    if (!any.typeUrl.endsWith("/connectrpc.conformance.v1." + inputName)) throw new Error("wrong input type");
    return messages[inputName].decode(any.value);
  });
  const result = { payloads: [] };
  const options = {
    metadata: metadata(req.requestHeaders),
    onHeaders: md => result.responseHeaders = headers(md),
    onTrailers: md => result.responseTrailers = headers(md),
    timeout: req.timeoutMs,
  };
  let sent = 0;
  let resume;
  async function* stream() {
    for (const value of input) {
      if (req.requestDelayMs) await new Promise(resolve => setTimeout(resolve, req.requestDelayMs));
      // Full duplex must receive each reply before sending the next request.
      const wait = req.streamType === 5 && new Promise(resolve => resume = resolve);
      sent++;
      yield value;
      if (wait) await wait;
    }
  }
  try {
    const streaming = req.streamType !== 1 && req.streamType !== 3;
    const output = await client[method](streaming ? stream() : input[0], options);
    if (req.streamType === 1 || req.streamType === 2) result.payloads.push(output.payload);
    else for await (const message of output) {
      result.payloads.push(message.payload);
      resume?.();
    }
  } catch (err) {
    if (!(err instanceof MuxConnectError)) throw err;
    result.error = {
      code: err.code, message: err.rawMessage,
      details: err.details.map(d => ({
        typeUrl: "type.googleapis.com/" + d.type, value: Uint8Array.from(atob(d.value), ch => ch.charCodeAt(0)),
      })),
    };
    if (err.responseHeader) result.responseHeaders = headers(Object.fromEntries(err.responseHeader));
    result.responseTrailers = headers(Object.fromEntries(err.metadata));
    if ([2, 4, 5].includes(req.streamType)) result.numUnsentRequests = input.length - sent;
  }
  return result;
}
