import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { extname, resolve, sep } from "node:path";
import { MIME } from "./harness.mjs";

export async function serveSite(repo, handler) {
  const docs = resolve(repo, "docs");
  const site = "https://browser-grpc.github.io/grpc-over-datachannels/";
  const prefix = new URL(site).pathname;
  const server = createServer(async (req,res) => {
    try {
      const path = new URL(req.url, site).pathname;
      if (handler && path.startsWith("/echo.Echo/")) return handler(req,res);
      const file = resolve(docs, path.slice(prefix.length) + (path.endsWith("/") ? "index.html" : ""));
      if (!path.startsWith(prefix) || !file.startsWith(docs + sep)) throw Error();
      const bytes = await readFile(file);
      res.writeHead(200, {"Access-Control-Allow-Origin":"*", "Content-Type": (MIME[extname(file)] || "application/octet-stream")}).end(bytes);
    } catch { res.writeHead(404).end(); }
  });
  await new Promise(r => server.listen(0, "127.0.0.1", r));
  const base = "http://127.0.0.1:" + server.address().port + prefix;
  return {server, base, docs, site, prefix};
}
