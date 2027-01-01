#!/usr/bin/env python3
"""Exercise the generated native bindings with the same host commands.

Run via make test-scatter, test-control or test-session. All build products except Cargo's ordinary
outputs live in a private temporary directory, including JVM and .NET files.
"""
import argparse
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile

from rpc_bindings import ROOT, FFI, INC, jni_library, lua_library, swift_module


def debug_dir(crate):
    return Path(os.environ.get("CARGO_TARGET_DIR", ROOT / crate / "target")).resolve() / "debug"


LIB = debug_dir(FFI)
LINK = [f"-L{LIB}", "-ldc_connect"]


def build(*args, cwd=ROOT, env=None):
    subprocess.run(args, cwd=cwd, check=True, env=env)


def driver(lang, tmp, env, suite, linked=True):
    drivers = ROOT / "examples" / suite / "steps"
    control = suite == "control"
    session = suite == "session"
    binding = "RpcSession" if session else "Scatter"
    module = "rpc_session" if session else "scatter"
    exe = tmp / f"steps-{lang}"
    src = drivers / "steps"
    cc = os.environ.get("CC", "cc")
    if lang == "rust":
        debug = debug_dir("rust")
        build("rustc", "--edition=2021", src.with_suffix(".rs"), "-L", f"dependency={debug}/deps",
              "--extern", f"grpc_dc={debug}/libgrpc_dc.rlib", "-o", exe)
    elif lang == "js":
        return ["node", src.with_suffix(".mjs")]
    elif lang == "python":
        env["PYTHONPATH"] = str(ROOT / "python")
        return [sys.executable, src.with_suffix(".py")]
    elif lang == "ruby":
        return ["ruby", src.with_suffix(".rb")]
    elif lang == "php":
        return ["php", "-d", f"ffi.enable={int(linked)}", src.with_suffix(".php")]
    elif lang == "dart":
        build("dart", "compile", "exe", src.with_suffix(".dart"), "-o", exe)
    elif lang == "go":
        env["CGO_LDFLAGS"] = f"-L{LIB} " + env.get("CGO_LDFLAGS", "")
        if not linked:
            env["CGO_ENABLED"] = "0"
        build("go", "build", "-buildvcs=false", *(["-tags=dc_connect"] if linked else []), "-o", exe,
              src.with_suffix(".go"), cwd=ROOT / "go", env=env)
    elif lang in ("c", "cpp"):
        compiler = [cc, "-std=c99"] if lang == "c" else [env.get("CXX", "c++"), "-std=c++17", "-pthread"]
        if control and linked:
            compiler.append("-DGRPCDC_RUST_CORE")
        if control and lang == "c":
            compiler.extend(["-pthread", "-ffunction-sections", "-Wl,--gc-sections", "c/grpcdc/grpcdc.c"])
        build(*compiler, "-Wall", "-Wextra", "-Werror", "-I", INC, "-I", ROOT / lang,
              src.with_suffix(f".{lang}"), *(LINK if linked else []), "-o", exe)
    elif lang == "zig":
        if control:
            module = "grpcdc"
            (tmp / "options.zig").write_text(f"pub const linked = {str(linked).lower()};\n")
        options = ["--dep", "options"] if control else []
        build("zig", "build-exe", "-lc", *(LINK if linked else []), "--dep", module, *options,
              f"-Mroot={src}.zig", "-I", INC, f"-M{module}=zig/grpcdc/{module}.zig",
              *([f"-Moptions={tmp}/options.zig"] if control else []), f"-femit-bin={exe}")
    elif lang == "swift":
        swift_module(tmp, session=session or control)
        sources = ["Wire", "Status", "Transport", "Codec"] if control else [binding]
        build("swiftc", "-j", "1", *(["-I", tmp] if linked else []),
              *(f"swift/grpcdc/{name}.swift" for name in sources),
              drivers / "main.swift", *(LINK if linked else []), "-o", exe)
    elif lang == "lua":
        if linked:
            lua_library(tmp, LIB, session=session or control)
        env["LUA_PATH"] = f"{ROOT}/lua/?.lua;;"
        env["LUA_CPATH"] = f"{tmp}/?.so"
        return [env.get("LUA", "lua5.4"), src.with_suffix(".lua")]
    elif lang in ("java", "scala", "kotlin"):
        jni = tmp / "libdc_connect_jni.so"
        if linked and not jni.exists():
            jni_library(tmp, "connect", LIB)
        env["GRPC_DC_CONNECT_JNI"] = str(jni)
        suffix = "kt" if lang == "kotlin" else lang
        names = ["ConnectMux", binding]
        if control:
            names = ["ConnectMux", "RustControl", "Codec"]
            if lang == "java":
                names.extend(["Wire", "StatusException", "Tracing", "Marshaler", "Unmarshaler"])
            else:
                names.extend(["Status", "Transport", "Wire" if lang == "kotlin" else "WireGen"])
        sources = [ROOT / lang / "grpcdc" / f"{name}.{suffix}" for name in names]
        sources.append(drivers / f"Steps.{suffix}")
        if lang == "kotlin":
            jar = tmp / "steps.jar"
            build("kotlinc", *sources, "-include-runtime", "-d", jar)
            return ["java", "-jar", jar]
        exe.mkdir()
        build(lang + "c", "-d", exe, *sources)
        return [lang, "-cp", exe, "grpcdc.Steps" if control else "Steps"]
    elif lang == "csharp":
        exe.mkdir()
        # Use the SDK's compile list, including the codecs selected by RustControl.
        # Keep restore and build outputs out of the checkout.
        shutil.copytree(ROOT / "csharp/grpcdc", tmp / "grpcdc",
                        ignore=shutil.ignore_patterns("bin", "obj"))
        shutil.copy(drivers / "Steps.cs", exe)
        (exe / "Steps.csproj").write_text("""<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup>
    <OutputType>Exe</OutputType>
    <TargetFramework>net8.0</TargetFramework>
    <ImplicitUsings>enable</ImplicitUsings>
    <Nullable>disable</Nullable>
  </PropertyGroup>
  <ItemGroup>
    <ProjectReference Include="../grpcdc/Grpcdc.csproj" />
  </ItemGroup>
</Project>""")
        build("dotnet", "build", "-c", "Release", "--disable-build-servers",
              "-m:1", "-p:TargetFrameworks=net8.0", cwd=exe)
        return ["dotnet", exe / "bin/Release/net8.0/Steps.dll"]
    else:
        raise ValueError(lang)
    return [exe]


def check_control(name, tmp, env, cases, reference):
    expected = [case["expect"] for case in cases]
    for linked in ([True] if name == "rust" else [False, True]):
        mode = "linked" if linked else "standalone"
        folder = tmp / f"{mode}-{name}"
        folder.mkdir()
        local = env.copy()
        local["GRPC_DC_TEST_LINKED"] = str(int(linked))
        cmd = driver(name, folder, local, "control", linked)
        if sys.platform == "linux" and name in {"c", "cpp", "go", "zig", "swift"}:
            # A silent fallback can produce the same result as Rust.
            symbols = subprocess.check_output(["nm", "-D", cmd[0]], text=True, stderr=subprocess.PIPE)
            for op in ["timeout_parts" if name in ("swift", "go") else "timeout_ms",
                       "timeout_encode", "traceparent", "frame_read", "frame_write", "json"]:
                if ("dc_control_" + op in symbols) != linked:
                    raise ValueError(f"{name}: wrong {mode} binding for {op}")
        actual = []
        for case in cases:
            line = subprocess.check_output([*cmd, *case["args"]], env=local, text=True, timeout=30)
            actual.append(line.strip())
            if actual[-1] != case["expect"]:
                raise ValueError(f"{name} {mode}: {case['args']!r}: {actual[-1]!r} != {case['expect']!r}")
        if reference is not None and actual != reference:
            raise ValueError(f"{name} {mode}: control output differs from Rust")
        print(f"ok: {name} {mode} ({len(cases)} control cases)", flush=True)
    return expected


def check_session(name, cmd, env, cases, reference):
    batches = []
    for case in cases:
        inputs = [str(int(case["incoming"])), str(case["limit"])]
        for op in case["commands"]:
            inputs.append(",".join(map(str, [op["op"], op["id"], op["arg"], *op["input"]])))
        result = subprocess.run([*cmd, *inputs], cwd=ROOT, env=env, text=True,
                                stdout=subprocess.PIPE, check=True, timeout=30)
        actual = [list(map(int, line.split(","))) for line in result.stdout.splitlines()]
        expected = [[op["code"], *op["bytes"]] for op in case["commands"]]
        if actual != expected:
            raise ValueError(f"{name} {case['name']}: {actual} != {expected}")
        batches.extend(actual)
    if reference is not None and batches != reference:
        raise ValueError(f"{name}: native session differs from Rust")
    print(f"ok: {name} ({len(cases)} session scenarios, {len(batches)} steps)", flush=True)
    return batches


def check_scatter(name, cmd, env, cases, reference):
    batches = []
    for case in cases:
        inputs = [json.dumps(item, separators=(",", ":")) for item in case["commands"]]
        result = subprocess.run([*cmd, *inputs], cwd=ROOT, env=env, text=True,
                                stdout=subprocess.PIPE, check=True, timeout=30)
        actual = [json.loads(line) for line in result.stdout.splitlines()]
        if len(actual) != len(inputs):
            raise ValueError(f"{name} {case['name']} returned {len(actual)} steps for {len(inputs)} commands")
        done = actual[-1]["done"]
        for key, expected in case["done"].items():
            if done[key] != expected:
                raise ValueError(f"{name} {case['name']} expected {key}={expected}, got {done[key]}")
        for n, step in enumerate(actual):
            if reference is not None and step != reference[len(batches)]:
                raise ValueError(f"{name} {case['name']} step {n} diverged from Rust\n"
                                 f"{step}\nexpected {reference[len(batches)]}")
            batches.append(step)
    print(f"ok: {name} ({len(cases)} scenarios, {len(batches)} transitions)", flush=True)
    return batches


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("languages", nargs="*", help="optional subset, always includes Rust")
    parser.add_argument("--report", type=Path)
    parser.add_argument("--suite", choices=["scatter", "session", "control"], default="scatter")
    args = parser.parse_args()
    check = check_session if args.suite == "session" else check_scatter
    fixture = json.loads((ROOT / "fixtures" / f"{args.suite}.json").read_text())
    cases = fixture["scenarios"]
    targets = fixture["languages"]
    languages = list(dict.fromkeys(["rust", *(args.languages or targets)]))
    unknown = set(languages).difference(targets)
    if unknown:
        parser.error(f"unknown targets {sorted(unknown)}")
    results = []
    reference = None
    with tempfile.TemporaryDirectory(prefix=f"dc-{args.suite}-") as directory:
        for lang in languages:
            print(f"== {lang}", flush=True)
            env = os.environ.copy()
            env["GRPC_DC_CONNECT_LIB"] = str(LIB / "libdc_connect.so")
            env["LD_LIBRARY_PATH"] = os.pathsep.join(filter(None, [str(LIB), env.get("LD_LIBRARY_PATH")]))
            try:
                if args.suite == "control":
                    steps = check_control(lang, Path(directory), env, cases, reference)
                else:
                    steps = check(lang, driver(lang, Path(directory), env, args.suite), env, cases, reference)
                if lang == "rust":
                    reference = steps
                results.append({"language": lang, "ok": True, "steps": len(steps)})
            except (ValueError, KeyError, TypeError, OSError, subprocess.SubprocessError) as err:
                print(f"FAIL: {lang}: {err}", file=sys.stderr, flush=True)
                results.append({"language": lang, "ok": False})
                if lang == "rust":
                    break
    if args.report:
        args.report.parent.mkdir(parents=True, exist_ok=True)
        args.report.write_text(json.dumps({"scenarios": len(cases), "results": results}, indent=2) + "\n")
    return int(len(results) != len(languages) or not all(row["ok"] for row in results))


if __name__ == "__main__":
    sys.exit(main())
