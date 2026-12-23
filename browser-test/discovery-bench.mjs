// Run on loopback only. The local adapter accepts the same Echo schema
// used to build the browser clients. Keep stdout machine-readable.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { createFileRegistry, fromBinary } from "@bufbuild/protobuf";
import { FileDescriptorSetSchema } from "@bufbuild/protobuf/wkt";
import { connectNodeAdapter } from "@connectrpc/connect-node";
import { launchBrowser, ROOT } from "./harness.mjs";
import { serveSite } from "./discovery-server.mjs";

const repo = resolve(process.env.DISCOVERY_EXPORT || ROOT);
const descriptor = await readFile(resolve(repo, "browser-test/connect_http_gen/echo.bin"));
const echo = createFileRegistry(fromBinary(FileDescriptorSetSchema, descriptor)).getService("echo.Echo");
const requests = {connect:0,grpcWeb:0};
const handler = connectNodeAdapter({grpc:false, routes(router) {
  router.rpc(echo.method.unary, req => ({message:"echo: " + req.message}));
}});
const { server, base } = await serveSite(repo,(req,res)=>{
  const type = req.headers["content-type"];
  if (type === "application/proto") requests.connect++;
  if (type === "application/grpc-web+proto") requests.grpcWeb++;
  return handler(req,res);
});
const name = process.argv[2] || "chromium";
let browser;
try {
  browser = await launchBrowser(name);
  const page = await browser.newPage();
  await page.goto(base+"benchmarks/");
  const report = await page.evaluate(async()=>{
    const {benchmark} = await import("../benchmark.mjs");
    return benchmark({loopback:true});
  });
  for (const total of Object.values(requests)) assert.equal(total,2*(1+5+report.count));
  assert.equal(report.rows.length,8);
  for (const row of report.rows) {
    assert(row.request >= row.size && row.response >= row.size+6);
    assert(row.p95 >= row.p50 && row.callsPerSecond > 0);
  }
  console.log(JSON.stringify({
    date:new Date().toISOString().slice(0,10), platform:process.platform+" "+process.arch,
    engine:name+" "+browser.version(), node:process.version, ...report,
  },null,2));
} finally {
  await browser?.close();
  server.close();
}
