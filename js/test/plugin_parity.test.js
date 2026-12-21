// The Node protoc plugin shim (webapp/protoc-gen-grpc-dc.mjs,
// driving the generated-JS emitters) must emit byte-identical
// output to the Racket plugins (bin/protoc-gen-grpc-dc-*) for
// every generator language, through a real protoc invocation.
// This keeps the private Racket code unpublished without a
// second emitter implementation: the shim is the public plugin.

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, symlinkSync, writeFileSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const SHIM = join(ROOT, "docs", "app", "protoc-gen-grpc-dc.mjs");
const LANGS = [
  "js", "c", "go", "python", "rust", "java", "csharp", "cpp",
  "swift", "kotlin", "dart", "zig", "lua", "ruby", "php",
  "scala", "wasm-go", "wasm-zig", "wasm-cpp", "wasm-swift",
  "wasm-kotlin", "wasm-scala", "kotlin-native",
];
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
      const a = tree(racketOut);
      const b = tree(nodeOut);
      assert.deepEqual([...b.keys()].sort(), [...a.keys()].sort(), `${lang}: file sets differ`);
      for (const [name, bytes] of a) {
        assert.ok(bytes.equals(b.get(name)), `${lang}: ${name} differs`);
      }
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
    assert.deepEqual([...outs.node.keys()].sort(), [...outs.racket.keys()].sort(), "js struct: file sets differ");
    for (const [name, bytes] of outs.racket) {
      assert.ok(bytes.equals(outs.node.get(name)), `js struct: ${name} differs`);
    }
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
    assert.deepEqual(tree(join(work, "racket")), tree(join(work, "web")));
  } finally {
    rmSync(work, {recursive: true, force: true});
  }
});

test("Connect method bindings agree across every plugin and the browser generator", () => {
  const work = mkdtempSync(join(tmpdir(), "grpc-dc-connect-bindings-"));
  try {
    let expected;
    for (const lang of LANGS) {
      const plugin = "protoc-gen-grpc-dc-" + lang;
      const link = join(work, plugin);
      symlinkSync(SHIM, link);
      for (const [target, path] of [["racket", join(ROOT, "bin", plugin)], ["web", link]]) {
        const out = join(work, target, lang);
        mkdirSync(out, { recursive: true });
        execFileSync("protoc", [
          `--plugin=${plugin}=${path}`, `--grpc-dc-${lang}_out=transport=all:${out}`,
          "-I", "proto", "proto/echo.proto",
        ], { cwd: ROOT });
        const binding = readFileSync(join(out, "echo.connect.json"), "utf8");
        expected ??= binding;
        assert.equal(binding, expected, lang + "/" + target);
        assert.ok(tree(out).size > 1, "service stubs must still be emitted");
      }
    }
    const { version, transport, methods } = JSON.parse(expected);
    assert.equal(version, 1);
    assert.equal(transport, "all");
    assert.deepEqual(methods.map(m => m.kind), ["unary", "server-streaming", "client-streaming", "bidi"]);
    assert.deepEqual(methods[0], {
      path: "/echo.Echo/Unary", kind: "unary", input: "echo.EchoRequest", output: "echo.EchoResponse",
    });
    for (const plugin of [join(work, "protoc-gen-grpc-dc-js"), join(ROOT, "bin", "protoc-gen-grpc-dc-js")]) {
      for (const option of ["transport=bogus", "transport=connect,struct_codec=true", "transport=connect,auth_config=json"]) {
        assert.throws(() => execFileSync("protoc", [
          `--plugin=protoc-gen-grpc-dc-js=${plugin}`, `--grpc-dc-js_out=${option}:${work}`,
          "-I", "proto", "proto/echo.proto",
        ], {cwd: ROOT, stdio: "pipe"}), /expected transport|Connect requires/);
      }
    }
  } finally {
    rmSync(work, {recursive: true, force: true});
  }
});
