// Verify the complete linked SDK run. Pair labels identify the selected
// builds. Execution evidence comes from isolated profiles and Wasm workers.
import assert from "node:assert/strict";
import {allControls} from "../js/test/control-usage.mjs";
import {endpoints, matrixPairs} from "../js/test/connect-native.mjs";
import {pages, verify} from "./connect-pages.mjs";

const transports = ["protobuf", "dcs1", "mux"];
const roles = ["client", "server"];
const typedOps = ["rpcPbScan", "rpcPbWrite", "structDecode", "structEncode"];
const backend = lang => lang === "js" ? "dc-connect-wasm" : lang === "rust" ? "grpc-dc" : "dc-connect-ffi";
const positive = n => Number.isSafeInteger(n) && n > 0;

function checkRows(files, name, keys, expected, validate) {
  const rows = files.get(name + ".json");
  assert.ok(Array.isArray(rows), "missing or malformed " + name);
  const missing = new Set(expected.map(key => JSON.stringify(key)));
  for (const row of rows) {
    const key = JSON.stringify(keys.map(k => row[k]));
    assert.ok(missing.delete(key), name + " duplicate or unexpected " + key);
    try {
      assert.ok(!row.skipped && !row.error && row.ok !== false);
      validate(row);
    } catch (cause) {
      throw Error(name + " invalid evidence for " + key, {cause});
    }
  }
  assert.equal(missing.size, 0, name + " missing " + missing.values().next().value);
  return rows.length;
}

export function linkedReport(files, viewer, engine, pairing) {
  const {languages, engines, setupRetry, hasCodecEvidence} = viewer;
  assert.ok(engine === "all" || engines.includes(engine), "unknown browser " + engine);
  const selected = engine === "all" ? engines : [engine];
  const native = Object.keys(endpoints), browser = Object.keys(pages);
  for (const names of [native, browser]) {
    assert.deepEqual(new Set(names), new Set(languages), "missing SDK endpoint");
  }
  const cases = languages.flatMap(lang => ["int32", "sfixed32"].map(schema => [lang, schema]));
  const keys = ["language", "schema"];
  const nativeSchemas = checkRows(files, "protobuf-linked", keys, cases, row => {
    assert.equal(row.backend, backend(row.language));
    for (const op of ["scan", "write", "structEncode", "structDecode"]) assert.ok(positive(row[op]), op);
    // Short varints are precomputed once when the Go and Python SDKs load.
    if (["go", "python"].includes(row.language)) assert.ok(row.write > 256);
  });
  const wasmSchemas = checkRows(files, "typed-wasm", keys, cases, row => {
    assert.deepEqual([...row.operations].sort(), typedOps);
  });
  const profiles = languages.flatMap(lang => roles.flatMap(role => transports.map(t => [lang, role, t])));
  const nativeRoles = checkRows(files, "linked-coverage", ["language", "role", "transport"], profiles, row => {
    assert.equal(row.ok, true);
    assert.equal(row.backend, backend(row.language));
    for (const op of ["read", "write", "metadata", "scan", "varint"]) assert.ok(positive(row[op]), op);
  });

  const mixed = [...browser, ...native.map(lang => "native/" + lang)];
  const pairs = {};
  let retries = 0;
  for (const target of ["native", ...selected]) {
    const local = target === "native";
    const peers = local ? native : mixed;
    const expected = matrixPairs(peers, peers, pairing);
    for (const codec of transports) {
      const name = target + "-" + codec;
      pairs[name] = checkRows(files, name, roles, expected, row => {
        assert.equal(row.engine, local ? undefined : target);
        assert.equal(row.ok, true);
        const retry = setupRetry(row);
        assert.notEqual(retry, null);
        if (retry) retries++;
        const out = local ? row : row.output;
        verify(out, row.client);
        const wire = codec !== "mux";
        if (wire) assert.ok(hasCodecEvidence(row, codec), "missing wire evidence");
        else assert.ok(!out.wire && !out.session, "unexpected codec evidence");
        const workers = roles.filter(role => !local && !row[role].startsWith("native/"));
        assert.equal(row.nativeCore, workers.length < 2 ? "linked" : undefined);
        if (local) {
          if (wire) assert.equal(out.session, "rust");
          return;
        }
        assert.deepEqual(Object.keys(out.sdk).sort(), workers);
        for (const role of roles) {
          if (!workers.includes(role)) {
            if (wire) assert.equal(out.session[role], "native");
            continue;
          }
          assert.equal(out.sdk[role], allControls);
          if (wire) {
            const stats = out.session[role];
            assert.ok(positive(stats.sent) && positive(stats.received), "missing Rust session activity");
          }
        }
      });
    }
  }
  const total = Object.values(pairs).reduce((sum, count) => sum + count, 0);
  return {pairing, nativeSchemas, wasmSchemas, nativeRoles, pairs, total, modes: total * 4, retries};
}
