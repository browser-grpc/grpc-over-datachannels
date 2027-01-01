// Reuse the staged language artifacts without repeating the toolchain builds.
import {scenarios} from "./wasm-scenarios.generated.mjs";
import {checkEcho} from "./wasm-echo.mjs";

const facades = ["", "_rust"].flatMap(suffix => [
  ...["cpp","swift","zig"].map(lang =>
    "wasm_facade" + suffix + "_page.html?wasm=/browser-test/echo_" + lang + ".wasm"),
  "wasm_kotlin" + suffix + "_page.html",
  "wasm_scalajs" + suffix + "_page.html",
]);
await checkEcho(scenarios,process.argv[2] ?? "all",facades);
