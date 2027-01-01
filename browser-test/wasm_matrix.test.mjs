// Browser client x server matrix (subset): pairs a native
// WASM client page of one runtime with a native WASM server
// page of another, in the same browser. Both pages are WebRTC
// offerers, so Node answers both offers on the pure-JS WebRTC
// stack and relays DataChannel bytes between the two channels
// untouched — the gRPC endpoints under test are the two
// browser runtimes, not Node. The per-runtime pages and their
// summaries come from the existing native browser tests; the
// canonical Echo semantics ("echo: hello", ticks, joins,
// deadline code 4) are shared by both roles.

import {checkEchoResult} from "./wasm-echo.mjs";
import {runWasmCases} from "./wasm-harness.mjs";

const PAIRS = [
  ["Kotlin native client", "wasm_kotlin_native_page.html", "Zig native server", "wasm_zig_native_server_page.html"],
  ["Swift native client", "wasm_swift_native_page.html", "Kotlin native server", "wasm_kotlin_native_server_page.html"],
  ["C++ native client", "wasm_cpp_native_page.html", "Swift native server", "wasm_swift_native_server_page.html"],
  ["Zig native client", "wasm_zig_native_page.html", "C++ native server", "wasm_cpp_native_server_page.html"],
  ["Go facade client", "wasm_page.html", "Kotlin native server", "wasm_kotlin_native_server_page.html"],
  ["Kotlin facade client", "wasm_kotlin_page.html", "C++ native server", "wasm_cpp_native_server_page.html"],
  ["Zig facade client", "wasm_zig_page.html", "Swift facade server", "wasm_swift_facade_server_page.html"],
  ["C++ facade client", "wasm_facade_page.html?wasm=/browser-test/echo_cpp.wasm", "Go facade server", "wasm_go_facade_server_page.html"],
  ["Swift facade client", "wasm_facade_page.html?wasm=/browser-test/echo_swift.wasm", "Kotlin facade server", "wasm_kotlin_facade_server_page.html"],
  ["Scala.js facade client", "wasm_scalajs_page.html", "Kotlin native server", "wasm_kotlin_native_server_page.html"],
  ["Zig native client", "wasm_zig_native_page.html", "Scala.js facade server", "wasm_scalajs_facade_server_page.html"],
  ["Kotlin facade client", "wasm_kotlin_page.html", "Zig facade server", "wasm_zig_facade_server_page.html"],
  ["Go facade client", "wasm_page.html", "C++ facade server", "wasm_cpp_facade_server_page.html"],
];

const cases = PAIRS.map(([clientLabel,clientPage,serverLabel,serverPage]) => ({
  label: clientLabel + " -> " + serverLabel,
  pages: [clientPage,serverPage],
}));

await runWasmCases(cases, async (name, {label}, [clientPg,serverPg]) => {
  await serverPg.evaluate(() => window.__runServer());
  const result = await clientPg.evaluate(() => window.__runWasm());
  checkEchoResult(result);
  console.log(name + ": " + label + " OK");
});
console.log("wasm browser matrix test passed");
