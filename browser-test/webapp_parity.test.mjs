// Webapp parity test: the fully client-side generator must
// produce stubs byte-identical to the native Racket protoc
// plugins, for the repo's echo.proto and for a two-file test
// schema exercising imports, all four method shapes, a deprecated
// method, and two services. The primary path runs the actual
// plugins inside the Racket/Wasm runtime (asserted via
// window.__generatedVia); a final case forces the built-in JS
// generators with ?gen=js and asserts identical output. Drives
// the real UI: upload files, click Generate, capture the
// downloaded zip, compare gen/<lang>/ entries.

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { availableParallelism, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { ROOT } from "./harness.mjs";
import { runWebapp, openGenerator, assertRacketVia, downloadZip } from "./webapp-harness.mjs";

const run = promisify(execFile);
function pascal(base) {
  // The Racket templates' pascal only capitalizes the first
  // character (their string-split separator is a literal string,
  // so it never splits); mirror that exactly.
  return base ? base[0].toUpperCase() + base.slice(1) : base;
}

function camel(base) {
  // Scala's template splits on "_" for real (separator "_").
  return base
    .split("_")
    .map((part) => (part ? part[0].toUpperCase() + part.slice(1) : part))
    .join("");
}

// plugin: protoc plugin suffix (bin/protoc-gen-grpc-dc-<plugin>);
// stub: generated file name for a proto base name; runtime: one
// sentinel path inside the zip's runtime/<lang>/ tree.
const LANG_CONFIG = {
  js: { plugin: "js", stub: (b) => `${b}_grpc_dc.js`, runtime: "channel.js" },
  go: { plugin: "go", stub: (b) => `${b}_grpc_dc.go`, runtime: "channel.go" },
  python: { plugin: "python", stub: (b) => `${b}_grpc_dc.py`, runtime: "channel.py" },
  rust: { plugin: "rust", stub: (b) => `${b}_grpc_dc.rs`, runtime: "src/lib.rs" },
  java: { plugin: "java", stub: (b) => `${pascal(b)}GrpcDc.java`, runtime: "Channel.java" },
  csharp: { plugin: "csharp", stub: (b) => `${pascal(b)}GrpcDc.cs`, runtime: "Channel.cs" },
  cpp: { plugin: "cpp", stub: (b) => `${b}_grpc_dc.hpp`, runtime: "channel.hpp" },
  swift: { plugin: "swift", stub: (b) => `${pascal(b)}GrpcDc.swift`, runtime: "Channel.swift" },
  kotlin: { plugin: "kotlin", stub: (b) => `${pascal(b)}GrpcDc.kt`, runtime: "Channel.kt" },
  dart: { plugin: "dart", stub: (b) => `${b}_grpc_dc.dart`, runtime: "channel.dart" },
  zig: { plugin: "zig", stub: (b) => `${b}_grpc_dc.zig`, runtime: "grpcdc/grpcdc.zig" },
  c: { plugin: "c", stub: (b) => `${b}_grpc_dc.h`, runtime: "grpcdc/grpcdc.h" },
  lua: { plugin: "lua", stub: (b) => `${b}_grpc_dc.lua`, runtime: "grpcdc/channel.lua" },
  ruby: { plugin: "ruby", stub: (b) => `${b}_grpc_dc.rb`, runtime: "grpcdc.rb" },
  php: { plugin: "php", stub: (b) => `${b}_grpc_dc.php`, runtime: "grpcdc.php" },
  scala: { plugin: "scala", stub: (b) => `${camel(b)}GrpcDc.scala`, runtime: "Channel.scala" },
  "wasm-go": { plugin: "wasm-go", stub: (b) => `${b}_wasm_dc.go`, runtime: "wasm_bridge.js" },
  "wasm-zig": { plugin: "wasm-zig", stub: (b) => `${b}_wasm_dc.zig`, runtime: "wasm_bridge.js" },
  "wasm-cpp": { plugin: "wasm-cpp", stub: (b) => `${b}_wasm_dc.hpp`, runtime: "wasm_bridge.js" },
  "wasm-swift": { plugin: "wasm-swift", stub: (b) => `${pascal(b)}WasmGrpcDc.swift`, runtime: "wasm_bridge.js" },
  "wasm-kotlin": { plugin: "wasm-kotlin", stub: (b) => `${pascal(b)}WasmGrpcDc.kt`, runtime: "wasm_bridge.js" },
  "wasm-scala": { plugin: "wasm-scala", stub: (b) => `${camel(b)}ScalaJsGrpcDc.scala`, runtime: "wasm_bridge.js" },
  "kotlin-native": { plugin: "kotlin-native", stub: (b) => `${pascal(b)}GrpcDc.kt`, runtime: "Channel.kt" },
};
const LANGS = (process.env.GRPC_DC_PARITY_LANGS ?? Object.keys(LANG_CONFIG).join(",")).split(",");

// Reuse the same independent native reference across browser engines.
const nativeCache = new Map();
const referenceRoot = await mkdtemp(join(tmpdir(), "grpcdc-ref-"));
const sharedCodecs = JSON.parse(await readFile(join(ROOT, "fixtures/shared-pb.json"), "utf8"));
const sharedOptions = Object.fromEntries(Object.keys(sharedCodecs).map(lang => [lang, "shared_pb=true"]));

const defaultOptions = { rust: "shared_pb=runtime,impl_message=true" };

async function sharedParameters(page, enabled = true, params = sharedOptions) {
  for (const [lang, options] of Object.entries(params)) {
    if (LANGS.includes(lang)) await page.fill('input[data-param="' + lang + '"]', enabled ? options : (defaultOptions[lang] ?? ""));
  }
}

async function checkShared(entries, refs) {
  for (const [lang, {file: message, helper}] of Object.entries(sharedCodecs)) {
    if (!LANGS.includes(lang)) continue;
    for (const file of [helper, message]) {
      const actual = entries.get("gen/" + lang + "/" + file);
      assert.ok(actual && actual.equals(await readFile(join(refs[lang], file))), "shared codec parity for " + file);
    }
    assert.ok(entries.get("README.md").includes(helper), "README documents " + helper);
  }
}

async function nativeReference(includeDir, fileArgs, paramsByLang = {}, languages = LANGS) {
  const refs = {};
  async function compile(lang) {
    const plugin = LANG_CONFIG[lang].plugin;
    const param = paramsByLang[lang] ?? defaultOptions[lang];
    const key = JSON.stringify([includeDir, fileArgs, plugin, param]);
    if (nativeCache.has(key)) {
      refs[lang] = nativeCache.get(key);
      return;
    }
    const outDir = await mkdtemp(join(referenceRoot, lang + "-"));
    await run(
      "protoc",
      [
        `--plugin=protoc-gen-grpc-dc-${plugin}=${join(ROOT, "bin", `protoc-gen-grpc-dc-${plugin}`)}`,
        `--grpc-dc-${plugin}_out=${param ? param + ":" : ""}${outDir}`,
        "-I", includeDir,
        ...fileArgs,
      ],
      { cwd: ROOT },
    );
    nativeCache.set(key, outDir);
    refs[lang] = outDir;
  }
  // Each protoc invocation starts a separate Racket VM. Keep the
  // independent reference builds bounded even on high-core hosts.
  const pending = languages.values();
  async function worker() {
    for (const lang of pending) await compile(lang);
  }
  const workers = Math.min(4, availableParallelism(), languages.length);
  const results = await Promise.allSettled(Array.from({length: workers}, worker));
  for (const result of results) if (result.status === "rejected") throw result.reason;
  return refs;
}

async function largeSchema(page, engine) {
  if (!LANGS.includes("js")) return;
  const source = [
    'syntax = "proto3";',
    "package bulk;",
    "message Payload {",
    ...Array.from({length: 1100}, (_, i) => "  string field_in_a_large_service_request_" + i + " = " + (i+1) + ";"),
    "}",
    "service BulkTransfer { rpc Send(Payload) returns (Payload); }",
  ].join("\n");
  const file = join(referenceRoot, "bulk.proto");
  await writeFile(file, source);
  const descriptor = join(referenceRoot, "bulk.pb");
  await run("protoc", ["--descriptor_set_out=" + descriptor, "-I", referenceRoot, file]);
  assert.ok((await readFile(descriptor)).length > 65536, "schema must exceed the worker input ring");
  const refs = await nativeReference(referenceRoot, ["bulk.proto"], {}, ["js"]);
  const expected = await readFile(join(refs.js, "bulk_pb.js"));
  assert.ok(expected.length > 262144, "response must exceed the worker output ring");
  await sharedParameters(page, false);
  await page.locator("#langs input[data-lang]").evaluateAll((boxes) => {
    for (const box of boxes) box.checked = box.dataset.lang === "js";
  });
  await page.setInputFiles("#upload", file);
  await page.waitForFunction(() => document.querySelector("#tree").textContent.includes("BulkTransfer"));
  const entries = await downloadZip(page);
  await assertRacketVia(page, engine);
  assert.ok(entries.get("gen/js/bulk_pb.js")?.equals(expected), engine + ": large message output differs");
  console.log(engine + ": large schema parity (" + expected.length + " byte module)");
}

async function runCase(name, page, baseUrl) {
  await openGenerator(page, baseUrl);
  assert.match(await page.textContent("#tree"), /echo\.Echo/);

  // Case 1: preloaded echo.proto, all languages, produced by
  // the actual Racket protoc plugins running in a Wasm runtime.
  assert.equal(await page.inputValue("#generate-transport"), "");
  await page.selectOption("#generate-transport", "connect");
  let entries = await downloadZip(page);
  await page.selectOption("#generate-transport", "");
  await assertRacketVia(page, name);
  const routes = Object.fromEntries(LANGS.map(lang => [lang, "transport=connect"]));
  routes.rust = defaultOptions.rust + ",transport=connect";
  let refs = await nativeReference(join(ROOT, "proto"), ["echo.proto"], routes);
  for (const lang of LANGS) {
    const expected = await readFile(join(refs[lang], "echo.connect.json"));
    const actual = entries.get("gen/" + lang + "/echo.connect.json");
    assert.ok(actual?.equals(expected), name + " " + lang + " Connect binding differs");
  }
  for (const lang of LANGS) {
    const stub = LANG_CONFIG[lang].stub("echo");
    const expected = await readFile(join(refs[lang], stub));
    const actual = entries.get(`gen/${lang}/${stub}`);
    assert.ok(actual, `zip missing gen/${lang}/${stub}`);
    assert.ok(actual.equals(expected), `${name}: browser ${lang} stub differs from native plugin`);
    assert.ok(entries.has(`runtime/${lang}/` + LANG_CONFIG[lang].runtime), "runtime bundled for " + lang);
  }
  if (LANGS.includes("python")) {
    const expectedPb = await readFile(join(refs.python, "echo_pb.py"));
    const actualPb = entries.get("gen/python/echo_pb.py");
    assert.ok(actualPb, "zip missing gen/python/echo_pb.py");
    assert.ok(actualPb.equals(expectedPb), `${name}: browser python messages differ from native plugin`);
  }
  // Zip completeness: generated message types for every language
  // that emits them, a manifest covering every entry with nothing
  // missing, and the README.
  const upperFirst = (b) => (b ? b[0].toUpperCase() + b.slice(1) : b);
  const MESSAGE_FILES = {
    js: (b) => `${b}_pb.js`,
    go: (b) => `${b}_pb.go`,
    python: (b) => `${b}_pb.py`,
    rust: (b) => `${b}_pb.rs`,
    java: (b) => `${upperFirst(b)}Pb.java`,
    csharp: (b) => `${upperFirst(b)}Pb.cs`,
    cpp: (b) => `${b}_messages.hpp`,
    swift: (b) => `${upperFirst(b)}Messages.swift`,
    kotlin: (b) => `${upperFirst(b)}Messages.kt`,
    "kotlin-native": (b) => `${upperFirst(b)}Messages.kt`,
    dart: (b) => `${b}_messages.dart`,
    zig: (b) => `${b}_messages.zig`,
    c: (b) => `${b}_messages.h`,
    lua: (b) => `${b}_messages.lua`,
    ruby: (b) => `${b}_pb.rb`,
    php: (b) => `${b}_pb.php`,
    scala: (b) => `${camel(b)}Messages.scala`,
  };
  for (const lang of LANGS) {
    const mf = MESSAGE_FILES[lang];
    if (!mf) continue;
    const mfName = mf("echo");
    const expectedMsg = await readFile(join(refs[lang], mfName));
    const actualMsg = entries.get(`gen/${lang}/${mfName}`);
    assert.ok(actualMsg, `zip missing gen/${lang}/${mfName}`);
    assert.ok(actualMsg.equals(expectedMsg), `${name}: browser ${lang} messages differ from native plugin`);
  }
  assert.ok(entries.has("README.md"), "zip carries README.md");
  assert.match(entries.get("README.md").toString(), /manifest\.json/, "README documents the manifest");
  const manifest = JSON.parse(entries.get("manifest.json").toString());
  assert.deepEqual(manifest.missing, [], "manifest reports nothing missing");
  assert.deepEqual(new Set(manifest.files), new Set(entries.keys()), "manifest files cover every zip entry");
  assert.ok(entries.has("proto/echo.proto"), "zip carries the schema");
  for (const lang of LANGS) {
    assert.ok(JSON.parse(entries.get("manifest.json").toString()).languages.includes(lang), "manifest lists " + lang);
  }

  // Case 2: two-file schema uploaded through the file input.
  await page.setInputFiles("#upload", [join(ROOT, "webapp/testdata/common.proto"), join(ROOT, "webapp/testdata/shop.proto"), join(ROOT, "webapp/testdata/my_api.proto")]);
  await page.waitForFunction(
    () => document.querySelector("#tree").textContent.includes("BillingAPI"),
    null,
    { timeout: 30000 },
  );
  entries = await downloadZip(page);
  await assertRacketVia(page, name);
  refs = await nativeReference(join(ROOT, "webapp/testdata"), ["common.proto", "shop.proto", "my_api.proto"]);
  if (LANGS.includes("python")) {
    for (const base of ["common", "shop", "my_api"]) {
      const expectedPb = await readFile(join(refs.python, `${base}_pb.py`));
      const actualPb = entries.get(`gen/python/${base}_pb.py`);
      assert.ok(actualPb, `zip missing gen/python/${base}_pb.py`);
      assert.ok(actualPb.equals(expectedPb), `${name}: browser python ${base} messages differ from native plugin`);
    }
  }
  for (const lang of LANGS) {
    for (const base of ["common", "shop", "my_api"]) {
      const stub = LANG_CONFIG[lang].stub(base);
      const expected = await readFile(join(refs[lang], stub));
      const actual = entries.get(`gen/${lang}/${stub}`);
      assert.ok(actual, `zip missing gen/${lang}/${stub}`);
      assert.ok(actual.equals(expected), `${name}: browser ${lang} ${base} stub differs from native plugin`);
    }
  }

  // Case 3: plugin parameters flow into generation; per-file
  // downloads match the zip entries; highlighting is rendered.
  await page.locator(".tab", { hasText: "echo.proto" }).first().click();
  const customOptions = {
    ...sharedOptions,
    js: sharedOptions.js + ",pb_import=./custom_pb.js",
    go: sharedOptions.go + ",go_package=shopapi",
  };
  await sharedParameters(page, true, customOptions);
  await page.selectOption('select[data-trace="python"]', "hooks");
  entries = await downloadZip(page);
  await assertRacketVia(page, name);
  refs = await nativeReference(join(ROOT, "proto"), ["echo.proto"], {
    ...customOptions,
    python: sharedOptions.python + ",trace=hooks",
  });
  await checkShared(entries, refs);
  assert.match(
    entries.get("gen/python/echo_grpc_dc.py").toString(),
    /set_tracer = grpcdc\.set_tracer/,
    "trace=hooks select wires the Python tracer re-export",
  );
  for (const lang of ["js", "go", "python"]) {
    if (!LANG_CONFIG[lang]) continue;
    const stub = LANG_CONFIG[lang].stub("echo");
    const expected = await readFile(join(refs[lang], stub));
    assert.ok(entries.get(`gen/${lang}/${stub}`).equals(expected), `${name}: ${lang} stub with plugin params differs`);
  }
  const [single] = await Promise.all([
    page.waitForEvent("download", { timeout: 30000 }),
    page.locator("#results a", { hasText: "gen/js/echo_grpc_dc.js" }).first().click(),
  ]);
  const singleBytes = await readFile(await single.path());
  assert.ok(singleBytes.equals(entries.get("gen/js/echo_grpc_dc.js")), "per-file download matches zip entry");
  assert.ok((await page.locator("#highlight .tok-kw").count()) > 0, "syntax highlighting rendered");

  // Use the same worker for a request and response larger than its rings.
  await largeSchema(page, name);

  // Case 4: a broken schema surfaces a compiler error, marks the
  // error line, and disables Generate.
  await page.fill("#editor", 'syntax = "proto3";\nservice {\n');
  await page.waitForSelector("#status.err", { timeout: 30000 });
  assert.match(await page.textContent("#status"), /syntax error/);
  assert.ok(await page.isDisabled("#generate"), "Generate disabled on compile error");
  await page.waitForSelector("#highlight .line-err", { timeout: 30000 });

  // Case 5: ?gen=js forces the built-in JS generators; output
  // must still be byte-identical (this is also the fallback the
  // app uses when the Racket runtime cannot start).
  await openGenerator(page, baseUrl, "?gen=js");
  await sharedParameters(page);
  await page.selectOption("#generate-transport", "all");
  entries = await downloadZip(page);
  await page.selectOption("#generate-transport", "");
  for (const lang of LANGS) {
    const binding = JSON.parse(entries.get("gen/" + lang + "/echo.connect.json"));
    assert.equal(binding.transport, "all");
    assert.equal(binding.methods.length, 4);
  }
  assert.equal(await page.evaluate(() => window.__generatedVia), "built-in generators");
  await sharedParameters(page, false);
  refs = await nativeReference(join(ROOT, "proto"), ["echo.proto"], sharedOptions);
  await checkShared(entries, refs);
  for (const lang of LANGS) {
    const stub = LANG_CONFIG[lang].stub("echo");
    const expected = await readFile(join(refs[lang], stub));
    const actual = entries.get(`gen/${lang}/${stub}`);
    assert.ok(actual && actual.equals(expected), `${name}: fallback ${lang} stub differs from native plugin`);
  }
  // The fallback message generators now cover every language
  // (byte-identical to the native plugins): stubs and message
  // types alike, so the fallback manifest reports nothing
  // missing.
  for (const lang of LANGS) {
    const mf = MESSAGE_FILES[lang];
    if (!mf) continue;
    const mfName = mf("echo");
    const expectedMsg = await readFile(join(refs[lang], mfName));
    const actualMsg = entries.get(`gen/${lang}/${mfName}`);
    assert.ok(actualMsg, `fallback zip missing gen/${lang}/${mfName}`);
    assert.ok(actualMsg.equals(expectedMsg), `${name}: fallback ${lang} messages differ from native plugin`);
  }
  if (LANGS.includes("java")) {
    const expectedJavaReq = await readFile(join(refs.java, "EchoRequest.java"));
    const actualJavaReq = entries.get("gen/java/EchoRequest.java");
    assert.ok(actualJavaReq && actualJavaReq.equals(expectedJavaReq),
      `${name}: fallback java message class differs from native plugin`);
  }
  const fbManifest = JSON.parse(entries.get("manifest.json").toString());
  assert.match(fbManifest.fallbackNote ?? "", /stubs and generated message types for every selected language/, "fallback manifest explains the coverage");
  assert.deepEqual(fbManifest.missing, [], "fallback manifest reports nothing missing: " + fbManifest.missing.join(", "));

  // Case 6: enum-bearing and proto2 schemas through the
  // built-in generators (the hand-mirrored emitters in
  // webgen.rkt). Message files for every language are
  // byte-compared against the native plugins; this is the
  // case that pins enum emission — e.g. the Rust Unknown(i32)
  // round-trip shape, now single-sourced via rust-enum-shape
  // in spec.rkt — plus proto2 presence/defaults/extensions
  // (legacy.proto) against drift between template-*.rkt and
  // their browser mirrors.
  await page.setInputFiles("#upload", [join(ROOT, "webapp/testdata/common.proto"), join(ROOT, "webapp/testdata/kitchen.proto"), join(ROOT, "webapp/testdata/features.proto"), join(ROOT, "webapp/testdata/legacy.proto")]);
  await page.waitForFunction(
    () => {
      const t = document.querySelector("#tree").textContent;
      return t.includes("kitchen.v1") && t.includes("feat.v1") && t.includes("legacy");
    },
    null,
    { timeout: 30000 },
  );
  entries = await downloadZip(page);
  assert.equal(await page.evaluate(() => window.__generatedVia), "built-in generators");
  refs = await nativeReference(join(ROOT, "webapp/testdata"), ["common.proto", "kitchen.proto", "features.proto", "legacy.proto"]);
  for (const lang of LANGS) {
    for (const base of ["kitchen", "features", "legacy"]) {
      const stub = LANG_CONFIG[lang].stub(base);
      const expected = await readFile(join(refs[lang], stub));
      const actual = entries.get(`gen/${lang}/${stub}`);
      assert.ok(actual && actual.equals(expected), `${name}: enum-corpus ${lang} ${base} stub differs from native plugin`);
      const mf = MESSAGE_FILES[lang];
      if (!mf) continue;
      const mfName = mf(base);
      const expectedMsg = await readFile(join(refs[lang], mfName));
      const actualMsg = entries.get(`gen/${lang}/${mfName}`);
      assert.ok(actualMsg, `enum-corpus zip missing gen/${lang}/${mfName}`);
      assert.ok(actualMsg.equals(expectedMsg), `${name}: enum-corpus ${lang} ${base} messages differ from native plugin`);
    }
  }
  // Case 7: the first-run demo makes real calls. Reload the
  // plain app (echo.proto preloaded) and click through it.
  await openGenerator(page, baseUrl);
  await page.click("#first-run");
  await page.waitForFunction(() => (window.__firstRunOutput ?? "").length > 0, null, { timeout: 120000 });
  const firstOut = await page.evaluate(() => window.__firstRunOutput);
  assert.match(firstOut, /echo: hello/, "first-run unary output: " + firstOut);
  assert.match(firstOut, /tick#0, tick#1, tick#2/, "first-run stream output: " + firstOut);
  assert.match(await page.textContent("#first-run-status"), /It worked/, "first-run status");

  // Case 8: the struct toggle passes struct_codec=true and
  // the struct artifacts land in the zip. Go needs full plugins.
  await page.selectOption('select[data-struct="js"]', "on");
  await page.selectOption('select[data-struct="go"]', "on");
  entries = await downloadZip(page);
  await assertRacketVia(page, name);
  assert.ok(entries.has("gen/go/echo_structdc.go"), "struct zip missing gen/go/echo_structdc.go");
  assert.match(entries.get("gen/js/echo_pb.js").toString(), /structdc/, "struct js pb carries the struct layout");
  await page.selectOption('select[data-struct="js"]', "off");
  await page.selectOption('select[data-struct="go"]', "off");
  // The bundled JS runtime carries the Connect transport and
  // the real-peer helpers.
  for (const f of ["connectmux.js", "connectdc.js", "rendezvous.js", "signaling.js"]) {
    assert.ok(entries.has("runtime/js/" + f), "zip missing runtime/js/" + f);
  }

  // Case 9: the starter kit downloads and its node project
  // actually runs against the bundled runtime.
  const starterEntries = await downloadZip(page, "#starter-kit");
  for (const p of ["projects/web/index.html", "projects/node/main.mjs", "projects/node/package.json", "projects/python/main.py", "RUN.md"]) {
    assert.ok(starterEntries.has(p), "starter kit missing " + p);
  }
  const starterDir = await mkdtemp(join(tmpdir(), "grpcdc-starter-"));
  try {
    for (const [name, data] of starterEntries) {
      const dest = join(starterDir, name);
      await mkdir(dirname(dest), { recursive: true });
      await writeFile(dest, data);
    }
    const { stdout } = await run("node", [join(starterDir, "projects/node/main.mjs")], { timeout: 60000 });
    assert.match(stdout, /Echo\.Unary ->/, "node starter unary line: " + stdout);
    assert.match(stdout, /Echo\.ServerStream ->/, "node starter stream line: " + stdout);
  } finally {
    await rm(starterDir, { recursive: true, force: true });
  }

  console.log(`${name}: webapp parity OK (echo + shop byte-identical to protoc, shared C, JS, Python and Rust helpers, params, per-file download, error surfaced, JS fallback identical, enum corpus identical, first-run, struct zip, starter kit)`);
}

try {
  await runWebapp("parity", runCase);
} finally {
  await rm(referenceRoot, {recursive: true, force: true});
}
