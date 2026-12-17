// Run inside a disposable public export. Deliberately use the published
// commands rather than private build targets or preinstalled modules.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { lessons } from "../docs/app/gen/tutorials.js";

process.chdir(fileURLToPath(new URL("../", import.meta.url)));
const mode = process.argv[2] || "all";
const wants = (...modes) => mode === "all" || modes.includes(mode);
const read = file => readFileSync(file, "utf8");
const run = (cmd, cwd = ".") => execFileSync("sh", ["-ec", cmd], {
  cwd, timeout: 120000, encoding: "utf8",
});
function checkDocs(files) {
  let links = 0;
  for (const path of files) {
    const source = read(path);
    const base = new URL(path, pathToFileURL(process.cwd() + "/"));
    for (const [, target] of source.matchAll(/\]\(([^\s)]+)\)/g)) {
      if (/^[a-z][\w+.-]*:/i.test(target)) continue;
      const url = new URL(target, base);
      assert.ok(existsSync(fileURLToPath(url)), path + " → " + target);
      if (path === "COVERAGE.md" && target.startsWith("#")) {
        assert.ok(source.includes("\n### " + target.slice(1) + "\n"), target);
      }
      links++;
    }
  }
  console.log(files.length, "guides and", links, "local references OK");
}

if (wants("readme-snippets", "tutorials")) {
  const docs = ["README.md", "QUICKSTART.md", "EXAMPLES.md", "MIGRATION.md", "COVERAGE.md",
    "BENCHMARKS.md", "docs/TROUBLESHOOTING.md", "examples/deploy/README.md"];
  for (const [, dir] of read("EXAMPLES.md").matchAll(/\(examples\/beginner\/([a-z0-9]+)\//g)) {
    docs.push("examples/beginner/" + dir + "/README.md");
    if (/^[a-z]/.test(dir)) docs.push(...["TESTS.md", "README.md", "TRACING.md"].map(name => dir + "/" + name));
  }
  checkDocs(docs);
  const command = read("BENCHMARKS.md").match(/    (node examples\/beginner\/benchmark.mjs)/)[1];
  const stats = run(command).trim().split("\n").map(line => JSON.parse(line));
  assert.deepEqual(stats.map(row => row.bytes), [32, 1024, 16384]);
  assert.ok(stats.every(r => r.calls === 3000 && r.callsPerSecond > 0 && r.p50us <= r.p95us && r.p95us <= r.p99us));
}

const guide = read("QUICKSTART.md");
if (wants("quickstart", "readme-snippets")) {
  assert.match(run("node js/examples/echo_demo.js"), /bidi +-> x, y/);
  const snippet = guide.match(/```js\n([\s\S]*?)\n```/)[1];
  writeFileSync("js/examples/first.mjs", snippet, { flag: "wx" });
  assert.equal(run("node js/examples/first.mjs").trim(), "echo: hello");
  run(guide.match(/    mkdir -p out\n    protoc .*/)[0]);
  assert.ok(existsSync("out/echo_grpc_dc.js") && existsSync("out/echo_pb.js"));
  console.log("Quickstart snippet and protoc OK");
}
if (wants("tutorials")) {
  assert.equal(lessons.length, 18);
  for (const [i, lesson] of lessons.entries()) {
    const id = String(i + 1).padStart(2, "0");
    const doc = read("examples/beginner/" + id + "/README.md");
    const cmd = doc.match(/```sh\n([\s\S]*?)\n```/)[1];
    assert.equal(cmd, lesson.command);
    const output = run(cmd);
    assert.ok(output.includes(lesson.expect), lesson.title + "\n" + output);
    assert.doesNotMatch(output, /# SKIP/);
    console.log(id, lesson.title, "OK");
  }
}
if (wants("generated-examples", "readme-snippets")) {
  const projects = [...read("EXAMPLES.md").matchAll(/\(examples\/beginner\/([a-z]+)\/\)/g)];
  assert.equal(new Set(projects.map(m => m[1])).size, 16);
  for (const [, lang] of projects) {
    const dir = "examples/beginner/" + lang;
    assert.ok(read(dir + "/compose.yaml").includes("docker/" + lang + ".Dockerfile"));
    assert.ok(existsSync("docker/" + lang + ".Dockerfile"));
    assert.doesNotMatch(read(lang + "/TESTS.md"), /`make test-/);
    run("sh -n run.sh", dir);
    run("sh -n pack.sh", dir);
    const command = read(lang + "/README.md").match(/    mkdir -p out\n    protoc [^\n]+\n[^\n]*proto\/echo.proto/)[0];
    mkdirSync("generated-" + lang);
    // Keep each README's relative paths intact and isolate the generated files.
    run("ln -s ../bin bin && ln -s ../proto proto && ln -s ../docs docs", "generated-" + lang);
    run(command, "generated-" + lang);
    assert.ok(run("ls out", "generated-" + lang).trim(), lang);
  }
  console.log("16 language projects and Echo plugins OK");
}
if (wants("clean-install")) {
  mkdirSync("install-test");
  run("npm pack --ignore-scripts --silent --pack-destination ../install-test", "js");
  run("npm install --ignore-scripts --no-audit --no-fund ./grpc-dc-*.tgz", "install-test");
  run("node --input-type=module -e 'import { Server, Channel } from \"grpc-dc\"; new Server()'", "install-test");
  console.log("Clean package import OK");
}
