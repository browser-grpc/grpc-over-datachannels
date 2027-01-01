"""Build the optional native SDK bindings in a private directory on Linux."""
import os
from pathlib import Path
import shutil
import subprocess

ROOT = Path(__file__).resolve().parents[1]
FFI = ROOT / "crates/dc-connect-ffi"
INC = FFI / "include"


def native_library(out, source, *args, core=None, struct_dir=None):
    link = [] if core is None else ["-I", INC, "-L", core, "-ldc_connect", f"-Wl,-rpath,{core}"]
    if struct_dir is not None:
        link += ["-L", struct_dir, "-lgrpc_dc", f"-Wl,-rpath,{struct_dir}"]
        args = (*args, "-DGRPCDC_STRUCT_CODEC")
    subprocess.run([os.environ.get("CC", "cc"), "-shared", "-fPIC", *args, ROOT / source,
                    *link, "-ldl", "-o", out], check=True)
    return str(out)


def jni_library(folder, name, core=None):
    inc = Path(shutil.which("javac")).resolve().parents[1] / "include"
    return native_library(Path(folder) / f"libdc_{name}_jni.so", f"java/jni/{name}_jni.c",
                          "-I", inc, "-I", inc / "linux", core=core)


def lua_library(folder, core, *, session=True, struct_dir=None):
    shim, extension = ("session", "dc_session") if session else ("connect", "dc_connect_core")
    return native_library(Path(folder) / f"{extension}.so", f"lua/native/{shim}_lua.c",
                          "-I", os.environ.get("LUA_INCLUDE", "/usr/include/lua5.4"),
                          core=core, struct_dir=struct_dir)


def swift_module(folder, *, session=True):
    module, header = ("DcSessionC", "dc_session.h") if session else ("DcConnectC", "dc_connect.h")
    (Path(folder) / "module.modulemap").write_text(
        f'module {module} [system] {{\n header "{INC}/{header}"\n export *\n}}\n')
