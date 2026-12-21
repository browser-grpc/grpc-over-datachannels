import assert from "node:assert/strict";
import { verified } from "../js/test/connect-native.mjs";

export const pages = {
  python: ["worker-echo.html", "worker-echo.html"],
  ruby: ["worker-echo.html", "worker-echo.html"],
  php: ["worker-echo.html", "worker-echo.html"],
  csharp: ["worker-echo.html", "worker-echo.html"],
  java: ["worker-echo.html", "worker-echo.html"],
  js: ["connect-js-page.html", "connect-js-page.html"],
  go: ["wasm_page.html", "wasm_go_facade_server_page.html"],
  scala: ["wasm_scalajs_page.html", "wasm_scalajs_facade_server_page.html"],
};
for (const [lang, base] of Object.entries({
  rust: "wasm_rust", lua: "wasm_lua", dart: "dart_wasm",
  c: "wasm_cpp_native", cpp: "wasm_cpp_native", kotlin: "wasm_kotlin_native",
  swift: "wasm_swift_native", zig: "wasm_zig_native",
})) pages[lang] = [base + "_page.html", base + "_server_page.html"];

export function verify(out, client) {
  if (out.lines) {
    assert.ok(verified(out.lines), out.lines.join(" | "));
    return;
  }
  assert.equal(out.unary, "echo: hello");
  const three = ["rust", "dart"].includes(client);
  assert.deepEqual(out.ticks, three ? ["tick#0", "tick#1", "tick#2"] : [0, 1, 2]);
  assert.equal(out.joined, three ? "a+b+c" : "a+b");
  assert.deepEqual(out.echoed, ["x", "y"]);
  assert.equal(out.deadlineCode, 4);
  assert.equal(out.unaryFailureCode, 3);
  assert.equal(out.metadataMessage, "echo: hello [meta]");
  assert.equal(out.serverStreamFailureCode, 3);
  assert.equal(out.bidiFailureCode, 3);
  assert.equal(out.unknownMethodCode, 12);
  assert.equal(out.cancelTerminated, true);
}
