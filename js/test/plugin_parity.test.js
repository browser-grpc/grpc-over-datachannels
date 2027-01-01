// The Node protoc plugin shim (webapp/protoc-gen-grpc-dc.mjs,
// driving the generated-JS emitters) must emit byte-identical
// output to the Racket plugins (bin/protoc-gen-grpc-dc-*) for
// every generator language, through a real protoc invocation.
// This keeps the private Racket code unpublished without a
// second emitter implementation: the shim is the public plugin.

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, symlinkSync, writeFileSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { endpoints } from "./connect-native.mjs";
import { pages } from "../../browser-test/connect-pages.mjs";
import {pluginRoot} from "./plugin-root.mjs";
const {languages, targets} = await import(new URL("gen/targets.mjs",pluginRoot));

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const SHIM = fileURLToPath(new URL("protoc-gen-grpc-dc.mjs",pluginRoot));
const LANGS = targets.map(([name]) => name);
test("every native plugin has client and server commands and browser fixtures", () => {
  assert.equal(languages.length, 16);
  assert.deepEqual(Object.keys(endpoints).sort(), languages);
  assert.deepEqual(Object.keys(pages).sort(), languages);
  for (const id of languages) {
    assert.ok(LANGS.includes(id), id);
    for (const role of ["client", "server"]) {
      const command = endpoints[id][role];
      assert.ok(Array.isArray(command) && command.length && command.every(Boolean), id + " " + role);
    }
    assert.equal(pages[id].length, 2);
    for (const file of pages[id]) assert.ok(existsSync(join(ROOT, "browser-test", file)), file);
  }
});

const PROTOS = [
  "webapp/testdata/kitchen.proto",
  "webapp/testdata/features.proto",
  "webapp/testdata/common.proto",
  "webapp/testdata/shop.proto",
  "proto/echo.proto",
  "proto/kafka.proto", // large generated files exercise the plugin envelope
];

function tree(dir, prefix = "") {
  const out = new Map();
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      for (const [k, v] of tree(join(dir, entry.name), rel)) out.set(k, v);
    } else {
      out.set(rel, readFileSync(join(dir, entry.name)));
    }
  }
  return out;
}

function assertSameOutput(reference, fallback, label) {
  assert.deepEqual([...fallback.keys()].sort(), [...reference.keys()].sort(), `${label}: file sets differ`);
  for (const [name, bytes] of reference) {
    assert.ok(bytes.equals(fallback.get(name)), `${label}: ${name} differs`);
  }
}

test("node plugin shim matches bin plugins byte-for-byte", () => {
  const work = mkdtempSync(join(tmpdir(), "grpc-dc-plugin-parity-"));
  try {
    const binDir = join(work, "bin");
    mkdirSync(binDir);
    for (const lang of LANGS) {
      const link = join(binDir, `protoc-gen-grpc-dc-${lang}`);
      symlinkSync(SHIM, link);
      const racketOut = join(work, "racket", lang);
      const nodeOut = join(work, "node", lang);
      mkdirSync(racketOut, { recursive: true });
      mkdirSync(nodeOut, { recursive: true });
      // The Racket plugin is invoked under its real name by
      // protoc; the shim ignores the name protoc used and takes
      // the language from its own argv[1] symlink name, so run
      // protoc once per plugin kind with matching -out params.
      execFileSync(
        "protoc",
        [
          `--plugin=protoc-gen-grpc-dc-${lang}=${join(ROOT, "bin", `protoc-gen-grpc-dc-${lang}`)}`,
          `--grpc-dc-${lang}_out=${racketOut}`,
          "-I", "webapp/testdata", "-I", "proto", ...PROTOS,
        ],
        { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"] },
      );
      execFileSync(
        "protoc",
        [
          `--plugin=protoc-gen-grpc-dc-${lang}=${link}`,
          `--grpc-dc-${lang}_out=${nodeOut}`,
          "-I", "webapp/testdata", "-I", "proto", ...PROTOS,
        ],
        { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"] },
      );
      assertSameOutput(tree(racketOut), tree(nodeOut), lang);
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test("js plugin struct_codec output is byte-identical (bin vs node)", () => {
  const work = mkdtempSync(join(tmpdir(), "grpc-dc-plugin-jsstruct-"));
  try {
    const outs = {};
    for (const [key, src] of [["racket", join(ROOT, "bin", "protoc-gen-grpc-dc-js")], ["node", SHIM]]) {
      const binDir = join(work, "bin-" + key);
      mkdirSync(binDir);
      // The exported shell wrapper resolves docs/app relative to its path.
      const plugin = key === "racket" ? src : join(binDir, "protoc-gen-grpc-dc-js");
      if (src !== plugin) symlinkSync(src, plugin);
      const out = join(work, key);
      mkdirSync(out, { recursive: true });
      execFileSync(
        "protoc",
        [
          `--plugin=protoc-gen-grpc-dc-js=${plugin}`,
          `--grpc-dc-js_out=${out}`,
          "--grpc-dc-js_opt=struct_codec=true",
          "-I", "proto", "proto/echo.proto",
        ],
        { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"] },
      );
      outs[key] = tree(out);
    }
    assertSameOutput(outs.racket, outs.node, "js struct");
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test("node plugin shim rejects struct_codec=true instead of silently emitting protobuf", () => {
  const work = mkdtempSync(join(tmpdir(), "grpc-dc-plugin-struct-"));
  try {
    const binDir = join(work, "bin");
    mkdirSync(binDir);
    const link = join(binDir, "protoc-gen-grpc-dc-java");
    symlinkSync(SHIM, link);
    const nodeOut = join(work, "node");
    mkdirSync(nodeOut, { recursive: true });
    let err = null;
    try {
      execFileSync(
        "protoc",
        [
          `--plugin=protoc-gen-grpc-dc-java=${link}`,
          `--grpc-dc-java_out=${nodeOut}`,
          "--grpc-dc-java_opt=struct_codec=true",
          "-I", "proto", "proto/echo.proto",
        ],
        { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"] },
      );
    } catch (e) {
      err = e;
    }
    assert.ok(err, "expected protoc to fail for struct_codec=true via the node shim");
    assert.match(String(err.stderr), /struct_codec/, "error should name struct_codec");
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test("JS proto3 optional fields distinguish absent from explicit defaults", async () => {
  const work = mkdtempSync(join(tmpdir(), "grpc-dc-presence-"));
  try {
    writeFileSync(join(work, "package.json"), '{"type":"module"}');
    writeFileSync(join(work, "presence.proto"), `syntax = "proto3";
      message Presence {
        optional int64 timeout_ms = 1;
        optional bool enabled = 2;
        optional string name = 3;
        optional bytes data = 4;
        optional fixed32 count = 5;
        optional double ratio = 6;
        uint32 implicit = 7;
      }`);
    const plugin = "protoc-gen-grpc-dc-js";
    const link = join(work, plugin);
    symlinkSync(SHIM, link);
    for (const [target, binary] of [["racket", join(ROOT, "bin", plugin)], ["web", link]]) {
      mkdirSync(join(work, target));
      execFileSync("protoc", [
        `--plugin=${plugin}=${binary}`, `--grpc-dc-js_out=${target}`, "-I.", "presence.proto",
      ], {cwd: work});
      const { Presence } = await import(pathToFileURL(join(work, target, "presence_pb.js")));
      const empty = Presence.decode(new Uint8Array());
      assert.deepEqual(Presence.encode(empty), new Uint8Array());
      assert.equal(empty.timeoutMs, undefined);
      assert.equal(empty.implicit, 0);
      const defaults = new Presence({
        timeoutMs: 0n, enabled: false, name: "", data: new Uint8Array(), count: 0, ratio: 0,
      });
      const wire = Uint8Array.of(8,0, 16,0, 26,0, 34,0, 45,0,0,0,0, 49,0,0,0,0,0,0,0,0);
      assert.deepEqual(Presence.encode(defaults), wire);
      assert.deepEqual(Presence.decode(wire), defaults);
    }
    assertSameOutput(tree(join(work, "racket")), tree(join(work, "web")), "js presence");
  } finally {
    rmSync(work, {recursive: true, force: true});
  }
});

test("Connect and DCS1 bindings agree across every plugin and the browser generator", async () => {
  const work = mkdtempSync(join(tmpdir(), "grpc-dc-connect-bindings-"));
  try {
    writeFileSync(join(work, "package.json"), '{"type":"module"}');
    const paint = join(ROOT, "fixtures", "dcs1");
    const descriptorPath = join(work, "brush.bin");
    execFileSync("protoc", [
      "-I", paint, "--descriptor_set_out=" + descriptorPath, "--include_imports", "brush.proto",
    ]);
    const descriptor = readFileSync(descriptorPath);
    let expected, dcs;
    for (const lang of LANGS) {
      const plugin = "protoc-gen-grpc-dc-" + lang;
      const link = join(work, plugin);
      symlinkSync(SHIM, link);
      for (const [target, path] of [["racket", join(ROOT, "bin", plugin)], ["web", link]]) {
        const out = join(work, target, lang);
        mkdirSync(out, { recursive: true });
        execFileSync("protoc", [
          `--plugin=${plugin}=${path}`, `--grpc-dc-${lang}_out=transport=all,codec=dcs1:${out}`,
          "-I", "proto", "-I", paint, "proto/echo.proto", "colors.proto", "brush.proto",
        ], { cwd: ROOT });
        // Imported enums belong to the service descriptor, never a
        // separate methodless binding that the shared codec cannot load.
        assert.ok(!existsSync(join(out, "colors.dcs1.json")), lang + "/" + target);
        const brush = JSON.parse(readFileSync(join(out, "brush.dcs1.json"), "utf8"));
        assert.deepEqual(Buffer.from(brush.descriptorHex, "hex"), descriptor);
        assert.deepEqual(brush.methods.map(m => m.path), ["/paint.Brush/Draw"]);
        if (lang === "js") {
          const {Color} = await import(pathToFileURL(join(out, "colors_pb.js")));
          const {Stroke} = await import(pathToFileURL(join(out, "brush_pb.js")));
          const stroke = new Stroke({color: Color.RED});
          assert.equal(Stroke.decode(Stroke.encode(stroke)).color, 1);
        }
        const binding = readFileSync(join(out, "echo.connect.json"), "utf8");
        const strict = readFileSync(join(out, "echo.dcs1.json"), "utf8");
        dcs ??= strict;
        assert.equal(strict, dcs, lang + "/" + target + " DCS1");
        expected ??= binding;
        assert.equal(binding, expected, lang + "/" + target);
      }
      const reference = tree(join(work, "racket", lang));
      assert.ok([...reference.keys()].some(file => !file.endsWith(".json")), "missing stubs for " + lang);
      assertSameOutput(reference, tree(join(work, "web", lang)), lang);
    }
    const { version, transport, methods } = JSON.parse(expected);
    const strict = JSON.parse(dcs);
    assert.deepEqual(strict.methods, methods);
    assert.equal(strict.codec, "dcs1");
    assert.deepEqual(Buffer.from(strict.descriptorHex, "hex"), readFileSync(join(ROOT, "fixtures/echo_descriptor_set.bin")));
    assert.equal(version, 1);
    assert.equal(transport, "all");
    assert.deepEqual(methods.map(m => m.kind), ["unary", "server-streaming", "client-streaming", "bidi"]);
    assert.deepEqual(methods[0], {
      path: "/echo.Echo/Unary", kind: "unary", input: "echo.EchoRequest", output: "echo.EchoResponse",
    });
    for (const plugin of [join(work, "protoc-gen-grpc-dc-js"), join(ROOT, "bin", "protoc-gen-grpc-dc-js")]) {
      for (const option of ["transport=bogus", "codec=typo", "codec=dcs1,auth_config=json", "transport=connect,auth_config=json"]) {
        assert.throws(() => execFileSync("protoc", [
          `--plugin=protoc-gen-grpc-dc-js=${plugin}`, `--grpc-dc-js_out=${option}:${work}`,
          "-I", "proto", "proto/echo.proto",
        ], {cwd: ROOT, stdio: "pipe"}), /expected transport|expected codec|requires service output/);
      }
    }
  } finally {
    rmSync(work, {recursive: true, force: true});
  }
});

// Keep these package expectations independent of the generator table.
const sharedCodecs = JSON.parse(readFileSync(join(ROOT, "fixtures/shared-pb.json"), "utf8"));
for (const [lang, options, mode = "true"] of [
  ...Object.keys(sharedCodecs).map(lang => [lang, lang === "go" ? "transport=connect,go_package=messages" : "transport=connect"]),
  ["rust", "rust_no_std=true"],
  ["rust", "impl_message=true", "runtime"],
  ...Object.keys(sharedCodecs).filter(lang => sharedCodecs[lang].runtime)
    .map(lang => [lang, "transport=all", "runtime"]),
]) {
  const {file:example, helper, signature, stream, inherits, runtime} = sharedCodecs[lang];
  test("shared_pb emits one " + lang + " codec per request, " + options, async () => {
    const work = mkdtempSync(join(tmpdir(), "grpc-dc-shared-codec-"));
    try {
      const plugin = "protoc-gen-grpc-dc-" + lang;
      const node = join(work, plugin);
      symlinkSync(SHIM, node);
      const builds = [];
      for (const [tag, bin, shared] of [
        ["racket", join(ROOT, "bin", plugin), true],
        ["fallback", node, true], ["inline", node, false],
      ]) {
        const out = join(work, tag);
        mkdirSync(out);
        execFileSync("protoc", [
          "--plugin=" + plugin + "=" + bin, "--grpc-dc-" + lang + "_out=" + out,
          "--grpc-dc-" + lang + "_opt=" + options + ",shared_pb=" + (shared ? mode : "false"), "-Iproto",
          "proto/echo.proto", "proto/events.proto", "proto/kafka.proto",
        ], {cwd:ROOT});
        const files = tree(out);
        if (lang === "rust") {
          assert.equal(files.get("echo_pb.rs").includes("::grpc_dc::impl_message_via_pb!(EchoRequest);"),
            options.includes("impl_message=true"));
        }
        const companion = shared && mode === "true";
        assert.equal(files.has(helper), companion);
        if (companion) {
          assert.ok(files.get(helper).includes(signature));
          if (stream) assert.ok(files.get(helper).includes(stream));
        }
        for (const base of ["events", "echo", "kafka"]) {
          const name = example.replace("echo", base).replace("Echo", base[0].toUpperCase() + base.slice(1));
          assert.ok(files.has(name), name);
          assert.equal(files.get(name).includes(signature), !shared);
          if (mode === "runtime") assert.equal(files.get(name).includes(runtime), shared);
          if (stream) {
            const stub = files.get(name.replace("_pb.", "_grpc_dc."));
            assert.equal(stub.includes(stream), !shared);
            assert.equal(stub.includes(inherits), shared);
          }
        }
        builds.push({files, bytes:lang === "js" ? await echoBytes(out,files)
          : lang === "c" ? cEchoBytes(out) : undefined});
      }
      const [racket,fallback,inline] = builds;
      assertSameOutput(racket.files, fallback.files, lang + " shared_pb");
      assert.deepEqual(racket.bytes, inline.bytes);
      const size = ({files}) => [...files.values()].reduce((sum,b) => sum + b.length,0);
      assert.ok(size(racket) < size(inline));
    } finally {
      rmSync(work,{recursive:true,force:true});
    }
  });
}

function cEchoBytes(out) {
  // Exercise headers that share a translation unit. No runtime or Rust library.
  const exe = join(out, "wire");
  const source = `
#include <stdio.h>
#include "echo_messages.h"
#include "events_messages.h"
#include "kafka_messages.h"
int main(void) {
  EchoRequest req;
  EchoRequest_init(&req);
  req.message = "shared";
  EchoPbBytes wire = EchoRequest_marshal(&req);
  KafkaPbBytes copy = KafkaPb_bytes_copy(wire.data, wire.len);
  int ok = fwrite(copy.data, 1, copy.len, stdout) == wire.len;
  free(wire.data);
  free(copy.data);
  return !ok;
}`;
  execFileSync(process.env.CC || "cc", ["-std=c99", "-Wall", "-Werror", "-x", "c",
    "-I", out, "-", "-o", exe], {input:source});
  return execFileSync(exe);
}

async function echoBytes(out,files) {
  if ([...files.values()].some(content => content.includes("../src/grpc-dc-protobuf.js"))) {
    const src = join(out, "..", "src");
    mkdirSync(src, {recursive:true});
    writeFileSync(join(src, "grpc-dc-protobuf.js"), readFileSync(join(ROOT, "js/src/grpc-dc-protobuf.js")));
    writeFileSync(join(src, "package.json"), '{"type":"module"}');
  }
  writeFileSync(join(out, "package.json"), '{"type":"module"}');
  for (const file of files.keys()) {
    if (file.endsWith(".js")) await import(pathToFileURL(join(out,file)));
  }
  const {EchoRequest} = await import(pathToFileURL(join(out,"echo_pb.js")));
  const bytes = EchoRequest.encode(new EchoRequest({message:"hello",count:321}));
  assert.equal(EchoRequest.decode(bytes).count,321);
  return bytes;
}

test("two distinct schemas cannot silently overwrite the same output path", () => {
  const work = mkdtempSync(join(tmpdir(), "grpc-dc-plugin-conflict-"));
  try {
    const plugin = "protoc-gen-grpc-dc-js";
    const shim = join(work, plugin);
    symlinkSync(SHIM, shim);
    for (const group of ["one", "two"]) {
      mkdirSync(join(work, group));
      writeFileSync(join(work, group, "item.proto"),
        'syntax = "proto3"; package ' + group + '; message Item { string id = 1; }\n');
    }
    for (const binary of [join(ROOT, "bin", plugin), shim]) {
      assert.throws(() => execFileSync("protoc", [
        "--plugin=" + plugin + "=" + binary, "--grpc-dc-js_out=.", "-I", ".",
        "one/item.proto", "two/item.proto",
      ], {cwd: work, stdio: "pipe"}), /conflicting generated files for item_/);
      assert.equal(existsSync(join(work, "item_pb.js")), false);
    }
  } finally {
    rmSync(work, {recursive: true, force: true});
  }
});
