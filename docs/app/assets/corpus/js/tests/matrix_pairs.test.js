// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { once } from "node:events";
import { matrixPairs, endpoints, startPeer } from "./connect-native.mjs";

test("matrix covers all pairs by default and both roles in each cycle", () => {
  const languages = Object.keys(endpoints);
  const native = languages.map(n => "native/" + n);
  const names = [...languages, ...native];
  const length = languages.length;
  assert.equal(matrixPairs(languages, languages, "all").length, length * length);
  assert.equal(matrixPairs(names, names, "all").length, 3 * length * length);
  const cycle = matrixPairs(names, names, "cycle");
  assert.equal(cycle.length, 3 * length);
  for (const [left, right] of [[languages, languages], [native, languages], [languages, native]]) {
    const pairs = cycle.filter(([a,b]) => left.includes(a) && right.includes(b));
    assert.deepEqual(new Set(pairs.map(([a]) => a)), new Set(left));
    assert.deepEqual(new Set(pairs.map(([,b]) => b)), new Set(right));
  }
  assert.deepEqual(matrixPairs(["a", "b"], ["c"], "cycle"), [["a","c"], ["b","c"]]);
  assert.throws(() => matrixPairs(names, names, "ci"), /MATRIX_PAIRING/);
});

test("a stalled grandchild cannot hold the adapter stderr pipe open", {
  skip: process.platform === "win32" && "requires POSIX process groups",
  timeout: 8000,
}, async t => {
  const cmd = `
    const {spawn} = require("node:child_process");
    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 15000)"],
                        {stdio:["ignore","ignore","inherit"]});
    child.unref();
  `;
  const adapter = startPeer(process.execPath, ["-e", cmd]);
  const closed = once(adapter, "close");
  t.after(() => adapter.stopTree());
  const [code] = await once(adapter, "exit");
  assert.equal(code, 0);
  adapter.stopTree();
  assert.deepEqual(await closed, [0, null]);
  adapter.stopTree();
});
