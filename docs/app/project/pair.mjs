// Run the selected native Echo apps. Language-specific commands live in
// js/test/interop-languages.mjs and use the user's installed toolchains.
import {execFileSync} from "node:child_process";
import {readFileSync} from "node:fs";
import {resolve} from "node:path";
import {fileURLToPath} from "node:url";

process.chdir(fileURLToPath(new URL(".", import.meta.url)));
const {client,server,protocol}=JSON.parse(readFileSync("pair.json"));
const env=process.env;
env.MATRIX_CLIENTS=client;
env.MATRIX_SERVERS=server;
delete env.MATRIX_PREBUILT;
delete env.CONNECT_REPORT_DIR;
delete env.CARGO_TARGET_DIR;

function cargo(manifest,...args) {
  execFileSync("cargo",["build","--manifest-path",manifest+"/Cargo.toml",...args],{stdio:"inherit"});
}
if ([client,server].includes("go")) execFileSync("bash",["scripts/build-connect-cores.sh"],{stdio:"inherit"});
if ([client,server].some(lang=>["c","cpp","swift","zig"].includes(lang))) cargo("rust","--release");
if (protocol==="connect") {
  cargo("crates/dc-connect","--locked","--bin","dc-connect-adapt");
  env.CONNECT_ADAPTER=resolve("crates/dc-connect/target/debug/dc-connect-adapt");
  env.CONNECT_BINDING=resolve("apps/connect-edge/testdata/echo.connect.json");
} else process.argv.push("--grpc-dc");
await import("./js/test/connect-matrix.mjs");
