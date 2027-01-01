"""LLVM execution evidence for the native SDK and its foreign bindings."""
import json
import os
from pathlib import Path
import re
import subprocess

from rpc_bindings import FFI

# Probe the shared scan and write loops, including the typed Vec path.
PB_SCAN = "PbPrefix.*scan"
PB_WRITE = "pb_emit_varint"


class CoreCoverage:
    def __init__(self, root):
        self.target = Path(root) / "instrumented"
        self.lib = self.target / "debug"
        rustc = os.environ.get("RUSTC", "rustc")
        sysroot = Path(subprocess.check_output([rustc, "--print", "sysroot"], text=True).strip())
        host = next(line.split(": ")[1] for line in subprocess.check_output(
            [rustc, "-vV"], text=True).splitlines() if line.startswith("host: "))
        self.tools = sysroot / "lib/rustlib" / host / "bin"
        if not all((self.tools / name).is_file() for name in ["llvm-cov", "llvm-profdata"]):
            raise RuntimeError("linked codec coverage requires rustup component add llvm-tools-preview")
        self.flags = os.environ.get("RUSTFLAGS", "") + " -C instrument-coverage"
        # Go's os.Exit does not run libc's exit hooks. Support LLVM's
        # continuous mode for that process, without changing the application.
        self.continuous_flags = self.flags + " -C llvm-args=-runtime-counter-relocation"
        self.env = {**os.environ, "RUSTFLAGS": self.continuous_flags,
                    "LLVM_PROFILE_FILE": str(Path(root) / "build-%p-%m.profraw")}
        subprocess.run(["cargo", "build", "--locked", "--manifest-path", FFI / "Cargo.toml",
                        "--target-dir", self.target], check=True, env=self.env)

    def counts(self, folder, prefix, binary, patterns):
        raw = list(folder.glob(f"{prefix}-*.profraw"))
        if not raw:
            raise RuntimeError(f"no profile for {prefix} in {folder}")
        merged = folder / f"{prefix}.profdata"
        subprocess.run([self.tools / "llvm-profdata", "merge", "-sparse", *raw, "-o", merged], check=True)
        data = json.loads(subprocess.check_output([
            self.tools / "llvm-cov", "export", binary, f"--instr-profile={merged}",
            "--name-regex", "|".join(patterns.values())]))
        functions = data["data"][0]["functions"]
        # The enclosing function and its nested closures can share a prefix.
        return {key: max((fn["count"] for fn in functions if re.search(pattern, fn["name"])), default=0)
                for key, pattern in patterns.items()}
