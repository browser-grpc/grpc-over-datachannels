import assert from "node:assert/strict";
import {existsSync} from "node:fs";
import test from "node:test";
import {allControls} from "../js/test/control-usage.mjs";
import {endpoints, matrixPairs} from "../js/test/connect-native.mjs";
import {pages} from "./connect-pages.mjs";
import {linkedReport} from "./linked-report.mjs";

const app = new URL("../webapp/compatibility.mjs", import.meta.url);
const viewer = await import(existsSync(app) ? app : "../docs/app/compatibility.mjs");
const native = Object.keys(endpoints);
const mixed = [...Object.keys(pages), ...native.map(n => "native/" + n)];
const lines = ["unary=echo: hello", "server_stream=tick#0,tick#1,tick#2", "client_stream=a+b+c",
  "bidi=x,y", "metadata=echo: hello [meta]", "deadline=4", "error_case=INVALID_ARGUMENT"];

function fixtures(pairing = "cycle") {
  const files = new Map();
  const put = (name, row) => {
    const file = name + ".json";
    if (!files.has(file)) files.set(file, []);
    files.get(file).push(row);
  };
  for (const language of native) {
    const backend = ({js: "dc-connect-wasm", rust: "grpc-dc"})[language] ?? "dc-connect-ffi";
    for (const schema of ["int32", "sfixed32"]) {
      put("protobuf-linked", {language, backend, schema, scan:1, write:257, structEncode:1, structDecode:1});
      put("typed-wasm", {language, schema, operations:["structEncode", "structDecode", "rpcPbScan", "rpcPbWrite"]});
    }
    for (const transport of ["protobuf", "dcs1", "mux"]) for (const role of ["client", "server"]) {
      put("linked-coverage", {language, backend, transport, role, read:1, write:1, metadata:1, scan:1, varint:1, ok:true});
    }
  }
  for (const engine of [undefined, ...viewer.engines]) {
    const names = engine ? mixed : native;
    for (const [client, server] of matrixPairs(names, names, pairing)) {
      for (const codec of ["protobuf", "dcs1", "mux"]) {
        const row = {client, server, engine, ok:true};
        const out = engine ? (row.output = {sdk:{}}) : row;
        out.lines = [...lines];
        if (codec !== "mux") {
          out.wire = {codec, bytes:130, frames:20, successful:{Unary:[1,1], ServerStream:[1,3], ClientStream:[3,1], Bidi:[2,2]}};
          out.session = engine ? {} : "rust";
        }
        for (const role of ["client","server"]) {
          const local = !engine || row[role].startsWith("native/");
          if (local) row.nativeCore = "linked";
          else out.sdk[role] = allControls;
          if (engine && out.session) out.session[role] = local ? "native" : {sent:3, received:4};
        }
        put((engine || "native") + "-" + codec, row);
      }
    }
  }
  return files;
}

test("linked reports cover all schema, endpoint, role and browser combinations", () => {
  const files = fixtures();
  files.get("webkit-mux.json")[0].offerRetry = "WEBKIT_LOCAL_PORT";
  const result = linkedReport(files, viewer, "all", "cycle");
  assert.equal(result.nativeSchemas, 32);
  assert.equal(result.wasmSchemas, 32);
  assert.equal(result.nativeRoles, 96);
  assert.equal(result.total, 480);
  assert.equal(result.retries, 1);
  assert.equal(linkedReport(files, viewer, "chromium", "cycle").total, 192);
  assert.equal(linkedReport(fixtures("all"), viewer, "all", "all").total, 7680);
  assert.throws(() => linkedReport(files, viewer, "all", "all"), /missing/);
});

for (const [index, [name, damage]] of [
  ["native-mux", r => delete r[0].nativeCore],
  ["native-protobuf", r => r[0].wire.successful.Bidi.pop()],
  ["native-dcs1", r => r[0].lines.pop()],
  ["chromium-dcs1", r => { r[1] = r[0]; }],
  ["firefox-protobuf", r => { r[0].output.session.server.sent = 0; }],
  ["firefox-mux", r => { r[0].offerRetry = "WEBKIT_LOCAL_PORT"; }],
  ["webkit-dcs1", r => { r[0].output.sdk.client &= ~1; }],
  ["webkit-mux", r => { r[0].skipped = true; }],
  ["linked-coverage", r => { r[0].role = "server"; }],
  ["linked-coverage", r => { r[0].metadata = 0; }],
  ["protobuf-linked", r => { r.find(x => x.language === "python").write = 256; }],
  ["protobuf-linked", r => { r[0].structDecode = 0; }],
  ["typed-wasm", r => { r[0].operations.pop(); }],
  ["typed-wasm", r => r.pop()],
].entries()) {
  test("reject incomplete " + name + " evidence (" + index + ")", () => {
    const files = fixtures();
    damage(files.get(name + ".json"));
    assert.throws(() => linkedReport(files, viewer, "all", "cycle"), new RegExp(name));
  });
}
