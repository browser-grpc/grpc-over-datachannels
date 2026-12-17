// Serve the unpublished tarball to an unmodified npm install in a new directory.
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

export async function installDownload(download) {
  const dir = mkdtempSync(join(tmpdir(), "grpc-dc-"));
  const cwd = join(dir, "download");
  const js = fileURLToPath(new URL("../js/", import.meta.url));
  const npm = process.platform === "win32" ? "npm.cmd" : "npm";
  const shell = process.platform === "win32";
  const registry = createServer();
  try {
    const packed = execFileSync(npm, ["pack", "--ignore-scripts", "--silent", "--pack-destination", ".", js],
      { cwd: dir, shell, encoding: "utf8" }).trim();
    const bytes = readFileSync(join(dir, packed));
    const pkg = JSON.parse(readFileSync(join(js, "package.json")));
    await new Promise(resolve => registry.listen(0, "127.0.0.1", resolve));
    const base = "http://127.0.0.1:" + registry.address().port;
    pkg.dist = { tarball: base + "/" + packed, shasum: createHash("sha1").update(bytes).digest("hex") };
    registry.on("request", (req, res) => {
      if (req.url === "/" + packed) return res.end(bytes);
      if (req.url !== "/grpc-dc") return res.writeHead(302, { Location: "https://registry.npmjs.org" + req.url }).end();
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ name: pkg.name, versions: { [pkg.version]: pkg }, "dist-tags": { latest: pkg.version } }));
    });
    await download.saveAs(join(dir, "lesson.zip"));
    mkdirSync(cwd);
    // Windows ships bsdtar, which reads ZIP archives and reports errors
    // directly. Expand-Archive depends on the installed .NET overloads.
    if (shell) execFileSync("tar.exe", ["-xf", "../lesson.zip"], { cwd });
    else execFileSync("unzip", ["-q", "../lesson.zip"], { cwd });
    assert.equal(JSON.parse(readFileSync(join(cwd, "package.json"))).dependencies["grpc-dc"], pkg.version);
    await promisify(execFile)(npm, ["install", "--ignore-scripts", "--no-audit", "--no-fund"], {
      cwd, shell, timeout: 90000, env: { ...process.env, npm_config_registry: base, npm_config_replace_registry_host: "always", npm_config_cache: join(dir, "cache") },
    });
    assert.equal(JSON.parse(readFileSync(join(cwd, "node_modules/grpc-dc/package.json"))).version, pkg.version);
    assert.match(execFileSync(process.execPath, ["main.mjs"], { cwd, encoding: "utf8", timeout: 15000 }), /reply: Ada/);
  } finally {
    registry.close();
    rmSync(dir, { recursive: true, force: true });
  }
}
