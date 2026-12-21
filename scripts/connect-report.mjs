// Generate a standalone report with the same checks as the browser viewer.
import {readFileSync, writeFileSync, existsSync, readdirSync} from "node:fs";
import {join} from "node:path";
import {pathToFileURL} from "node:url";
const dir = process.env.CONNECT_REPORT_DIR;
if (!dir) throw Error("Set CONNECT_REPORT_DIR to the matrix results directory");
const app = existsSync("webapp/compatibility.mjs") ? "webapp" : "docs/app";
const {report} = await import(pathToFileURL(join(app, "compatibility.mjs")));
const files = new Map();
for (const sub of ["", "chromium", "firefox", "webkit"]) {
  if (!existsSync(join(dir, sub))) continue;
  for (const name of readdirSync(join(dir, sub))) {
    if (!name.endsWith(".json")) continue;
    files.set(sub ? sub + "/" + name : name, JSON.parse(readFileSync(join(dir, sub, name), "utf8")));
  }
}
const result = report(files, process.argv.includes("--browser-only"));
const head = readFileSync(join(app, "compatibility.html"), "utf8").split("<!-- interactive -->")[0];
writeFileSync(join(dir, "compatibility.html"), head + result.html);
console.log(result.summary);
if (!result.ok) process.exitCode = 1;
