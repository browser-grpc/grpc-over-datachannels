// Usage: node wasm_facade.test.mjs <label> <page> [chromium|firefox|webkit|all]
import {checkFacade} from "./wasm-echo.mjs";
const [, , label = "WASM facade", path = "wasm_facade_page.html", which = "all"] = process.argv;
await checkFacade(label, path, which);
