#!/usr/bin/env python3
"""Run real Echo applications with the optional Rust SDK paths on Linux.

Reuse the independent wire checks, browser fixtures and command recipes of
the ordinary matrix. Only endpoint processes can contribute coverage.
"""
import argparse
import json
import os
from pathlib import Path
import subprocess
import tempfile

from rpc_bindings import FFI, ROOT, jni_library, lua_library, swift_module
from rpc_coverage import PB_SCAN, PB_WRITE, CoreCoverage

ROLES = ("client", "server")
FFI_SYMBOLS = {"read": "dc_control_frame_read", "write": "dc_control_frame_write",
               "metadata": "dc_control_json", "scan": "dc_control_pb_scan", "varint": "dc_control_pb_write"}
SDK_SYMBOLS = {"read": "frame.*split", "write": "frame.*encode", "metadata": "control_json.*read_",
               "scan": PB_SCAN, "varint": PB_WRITE}
WASM_EXPORTS = {"read": "rpcFrameRead", "write": "rpcFrameWrite", "metadata": "rpcControlJson",
                "scan": "rpcPbScan", "varint": "rpcPbWrite"}


def prepare(folder, proof):
    if proof:
        lib = proof.lib
        sdk = proof.target / "sdk"
        subprocess.run(["cargo", "build", "--locked", "--manifest-path", "rust/Cargo.toml",
                        "--target-dir", sdk, "--example", "echo_client_stdio", "--example", "echo_server_stdio"],
                       check=True, env=proof.env)
        (folder / "bin").mkdir()
        for role in ROLES:
            name = f"echo_{role}_stdio"
            (folder / "bin" / f"rust_{name}").symlink_to(sdk / "debug/examples" / name)
    else:
        target = Path(os.environ.get("CARGO_TARGET_DIR", FFI / "target")).resolve()
        subprocess.run(["cargo", "build", "--locked", "--manifest-path", FFI / "Cargo.toml",
                        "--target-dir", target], check=True)
        lib = target / "debug"
    library = lib / "libdc_connect.so"
    (folder / library.name).symlink_to(library)
    # The optional Lua shim links both libraries before the first pair runs.
    subprocess.run(["cargo", "build", "--locked", "--release", "--lib",
                    "--manifest-path", ROOT / "rust/Cargo.toml", "--target-dir", ROOT / "rust/target"], check=True)
    struct_dir = ROOT / "rust/target/release"
    lua_library(folder, lib, struct_dir=struct_dir)
    swift_module(folder)
    env = dict(os.environ, MATRIX_CORE_DIR=str(folder), MATRIX_PREBUILT="0",
               GRPC_DC_CONNECT_JNI=jni_library(folder, "connect", lib),
               GRPC_DC_CONNECT_LIB=str(library),
               GRPCDC_STRUCTDC_LIB=str(struct_dir / "libgrpc_dc.so"),
               CGO_ENABLED="1", CGO_LDFLAGS=f"-L{lib} " + os.environ.get("CGO_LDFLAGS", ""),
               LUA=os.environ.get("LUA", "lua5.4"), LUA_CPATH=f"{folder}/?.so;;")
    env["LD_LIBRARY_PATH"] = os.pathsep.join(filter(None, [str(lib), env.get("LD_LIBRARY_PATH")]))
    env.pop("MATRIX_CORE_PROFILES", None)
    env.pop("LLVM_PROFILE_FILE", None)
    return env


def evidence(proof, folder, lang, role, transport):
    prefix = f"{lang}-{role}"
    if lang == "js":
        # A server may be killed as soon as its client exits. The Wasm
        # preloader writes only the first completed call to each export.
        exports = (folder / f"{prefix}.log").read_text().splitlines()
        counts = {key: int(name in exports) for key, name in WASM_EXPORTS.items()}
        backend = "dc-connect-wasm"
    elif lang == "rust":
        sdk = proof.target / "sdk/debug/examples" / f"echo_{role}_stdio"
        counts = proof.counts(folder, prefix, sdk, SDK_SYMBOLS)
        backend = "grpc-dc"
    else:
        counts = proof.counts(folder, prefix, proof.lib / "libdc_connect.so", FFI_SYMBOLS)
        backend = "dc-connect-ffi"
    row = dict(language=lang, role=role, transport=transport, backend=backend, **counts)
    # Go and Python can encode the whole Echo fixture with their small
    # varint caches. Require actual message scans, plus frame and JSON I/O.
    row["ok"] = all(counts.values())
    print("RUST_SDK", json.dumps(row, sort_keys=True), flush=True)
    return row


def run(args, folder):
    cache = args.build_dir.resolve() if args.build_dir else folder
    cache.mkdir(parents=True, exist_ok=True)
    proof = CoreCoverage(cache) if args.verify_core else None
    env = dict(os.environ) if args.mode == "browser" else prepare(folder, proof)
    env["MATRIX_LINKED_WASM"] = "1"
    reports = Path(env.get("CONNECT_REPORT_DIR", folder)).resolve()
    reports.mkdir(parents=True, exist_ok=True)
    env["CONNECT_REPORT_DIR"] = str(reports)
    if proof:
        env["MATRIX_PAIRING"] = "cycle"
    rows = []
    for mode in (("native", "mixed") if args.mode == "all" else (args.mode,)):
        for codec in args.transport or ("protobuf", "dcs1", "mux"):
            mux = codec == "mux"
            command = ["bash", "scripts/test-connect-matrix.sh", mode] if mux else [
                "bash", "scripts/test-codec-matrix.sh", mode, codec]
            if proof:
                profiles = folder / codec
                profiles.mkdir()
                env["MATRIX_CORE_PROFILES"] = str(profiles)
            print("Linked Echo", mode, codec, flush=True)
            subprocess.run(command, check=True, env={**env, "MATRIX_SESSION": "0" if mux else "1"})
            env["MATRIX_PREBUILT"] = "1"
            if proof:
                results = json.loads((reports / f"native-{codec}.json").read_text())
                for role in ROLES:
                    languages = set(pair[role] for pair in results if pair["ok"])
                    if not languages:
                        raise RuntimeError(f"no {role} results")
                    if not env.get(f"MATRIX_{role.upper()}S"):
                        expected = json.loads((ROOT / "fixtures/control.json").read_text())["languages"]
                        if languages != set(expected):
                            raise RuntimeError(f"incomplete {role} coverage: {languages}")
                    rows.extend(evidence(proof, profiles, lang, role, codec) for lang in sorted(languages))
        if proof:
            (reports / "linked-coverage.json").write_text(json.dumps(rows, indent=2) + "\n")
            passed = sum(row["ok"] for row in rows)
            print(f"Rust SDK checks passed {passed} / {len(rows)}")
            if passed != len(rows):
                raise SystemExit(1)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("mode", choices=("native", "browser", "mixed", "all"))
    parser.add_argument("--transport", choices=("protobuf", "dcs1", "mux"), action="append")
    parser.add_argument("--verify-core", action="store_true", help="Verify executed SDK functions in a native cycle")
    parser.add_argument("--build-dir", type=Path, help="Reuse instrumented Cargo builds across runs")
    args = parser.parse_args()
    if args.verify_core and args.mode != "native":
        parser.error("SDK execution profiling requires native mode")
    if args.transport and len(set(args.transport)) != len(args.transport):
        parser.error("duplicate transport")
    os.chdir(ROOT)
    with tempfile.TemporaryDirectory(prefix="grpc-dc-linked-") as tmp:
        run(args, Path(tmp))


if __name__ == "__main__":
    main()
