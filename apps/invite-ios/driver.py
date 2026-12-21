"""Local CI worker on the Mac. Only our disposable devices and files are touched."""
from pathlib import Path
import re
import subprocess
import sys
import time


def call(*args, timeout=30):
    return subprocess.check_output(args, timeout=timeout, text=True).strip()


def simulator(version):
    tool = "/Library/Developer/PrivateFrameworks/CoreSimulator.framework/Versions/A/Resources/bin/simctl"
    bundle = "org.browsergrpc.DirectEchoCI"
    runtime = "com.apple.CoreSimulator.SimRuntime.iOS-" + version.replace(".", "-")
    device = call(tool, "create", "Direct Echo CI " + version,
                  "com.apple.CoreSimulator.SimDeviceType.iPhone-16", runtime)
    if not re.fullmatch("[A-F0-9a-f-]{36}", device):
        raise RuntimeError("No temporary simulator")
    try:
        call(tool, "boot", device)
        call(tool, "bootstatus", device, timeout=115)
        # Smoke-test the ordinary app without opening any invitation.
        call(tool, "install", device, "apps/invite-ios/target/DirectEcho.app")
        call(tool, "launch", device, "org.browsergrpc.DirectEcho")
        time.sleep(2)
        call(tool, "terminate", device, "org.browsergrpc.DirectEcho")
        call(tool, "install", device, "apps/invite-ios/target/DirectEchoCI.app")
        folder = Path(call(tool, "get_app_container", device, bundle, "data")) / "Documents"
        folder.mkdir(exist_ok=True)
        call(tool, "launch", device, bundle)
        print("ready", flush=True)
        for line in sys.stdin:
            (folder / "incoming").write_text(line.strip())
            (folder / "incoming").replace(folder / "request")
            until = time.monotonic() + 36
            finished = False
            while time.monotonic() < until:
                for name in ("reply", "result"):
                    path = folder / name
                    if path.exists():
                        value = path.read_text()
                        path.unlink()
                        finished = name == "result"
                        print(("reply " if name == "reply" else "") + value, flush=True)
                if finished:
                    break
                time.sleep(.04)
            else:
                raise RuntimeError("Simulator did not finish Echo")
    finally:
        subprocess.run([tool, "shutdown", device], check=False, stdout=subprocess.DEVNULL)
        call(tool, "delete", device)


def android():
    home = Path.home()
    sdk = home / "Library/Android/sdk"
    adb = str(sdk / "platform-tools/adb")
    serial = "emulator-5584"
    if serial in call(adb, "devices"):
        raise RuntimeError("The reserved CI emulator port is occupied")
    proc = subprocess.Popen([str(sdk / "emulator/emulator"), "-avd", "grpc-dc-api35",
        "-port", "5584", "-read-only", "-no-window", "-no-audio", "-no-snapshot",
        "-no-boot-anim", "-no-metrics", "-gpu", "swiftshader", "-memory", "2048", "-cores", "2"],
        stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    device = [adb, "-s", serial]
    try:
        for _ in range(120):
            if proc.poll() is not None:
                raise RuntimeError("AVD exited")
            status = subprocess.run(device + ["shell", "-n", "getprop", "sys.boot_completed"],
                                    capture_output=True, text=True, timeout=10)
            if status.stdout.strip() == "1":
                # Boot completion can precede netd installing the AVD route.
                routes = subprocess.run(device + ["shell", "-n", "ip", "-4", "route", "show", "table", "all"],
                                        capture_output=True, text=True, timeout=10)
                if re.search(r"^default via ", routes.stdout, re.M):
                    break
            time.sleep(1)
        else:
            raise RuntimeError("AVD boot timeout")
        if not re.search(r"^\s*Accounts: 0\s*$", call(*device, "shell", "-n", "dumpsys", "account"), re.M):
            raise RuntimeError("Use an AVD without accounts")
        package = "org.browsergrpc.direct"
        for suffix, apk in [("", "DirectRPC"), (".ci", "DirectRPCCI")]:
            app = package + suffix
            call(*device, "install", "apps/invite-android/target/" + apk + ".apk")
            call(*device, "shell", "-n", "am", "start", "-W", "-n", app + "/" + package + ".Main")
            time.sleep(1)
            if not call(*device, "shell", "-n", "pidof", app):
                raise RuntimeError("Android app did not launch")
            if not suffix:
                call(*device, "shell", "-n", "am", "force-stop", app)
        # The debuggable app consumes only its own private files. No invitation
        # or token is passed as an Android intent or command line argument.
        sandbox = device + ["shell", "-T", "run-as", package + ".ci", "sh", "-c"]
        print("ready", flush=True)
        for line in sys.stdin:
            subprocess.run(sandbox + ["'cat >files/pending-in && mv files/pending-in files/request'"],
                           input=line, text=True, check=True, timeout=5)
            until = time.monotonic() + 36
            while time.monotonic() < until:
                values = call(*sandbox, """'for name in reply result; do
                    if [ -f files/$name ]; then
                      echo "$name $(cat files/$name)"
                      rm files/$name
                    fi
                done; true'""", timeout=5)
                for value in values.splitlines():
                    if value.startswith("reply "):
                        print(value, flush=True)
                    elif value.startswith("result "):
                        print(value[7:], flush=True)
                if "result " in values:
                    break
                time.sleep(.08)
            else:
                raise RuntimeError("Android app did not finish RPC")
    finally:
        if proc.poll() is None:
            proc.terminate()
            try:
                proc.wait(timeout=22)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait()


if __name__ == "__main__":
    if sys.argv[1] == "android":
        android()
    elif sys.argv[1] in ("18.4", "18.5"):
        simulator(sys.argv[1])
