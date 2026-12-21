"""Run on the Mac. Relay WebDriver commands only over the SSH stdio pipes."""
import json
import os
import socket
import subprocess
import sys
import time
import urllib.error
import urllib.request

os.environ["PATH"] = "/opt/homebrew/bin:/usr/local/bin:" + os.environ["PATH"]
devices = subprocess.check_output(["idevice_id", "-l"], text=True).splitlines()
if len(devices) != 1 or subprocess.check_output(
    ["ideviceinfo", "-u", devices[0], "-k", "DeviceClass"], text=True
).strip() != "iPad":
    sys.exit("Connect exactly one paired iPad over USB")

with socket.socket() as sock:
    sock.bind(("127.0.0.1", 0))
    port = str(sock.getsockname()[1])
origin = "http://127.0.0.1:" + port
driver = subprocess.Popen(["safaridriver", "-p", port],
                          stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL)


def call(path, body=None, method=None):
    data = json.dumps(body).encode() if body is not None else None
    request = urllib.request.Request(origin + path, data=data, method=method,
                                     headers={"Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(request, timeout=55) as response:
            return json.load(response)["value"]
    except urllib.error.HTTPError as error:
        message = json.load(error)["value"]["message"].replace(devices[0], "[iPad]")
        raise RuntimeError(message[:300]) from None


def reply(value):
    print(json.dumps(value), flush=True)


session = None
try:
    for _ in range(50):
        if driver.poll() is not None:
            raise RuntimeError("SafariDriver stopped")
        try:
            if call("/status")["ready"]:
                break
        except urllib.error.URLError:
            pass
        time.sleep(0.1)
    else:
        raise RuntimeError("SafariDriver unavailable")
    caps = {"browserName": "Safari", "platformName": "iOS",
            "safari:useSimulator": False, "safari:deviceUDID": devices[0]}
    # Safari can still be detaching a previous session after DELETE succeeds.
    for attempt in range(3):
        try:
            result = call("/session", {"capabilities": {"alwaysMatch": caps}})
            break
        except RuntimeError as error:
            if attempt == 2 or "could not connect to device" not in str(error).lower():
                raise
            time.sleep(2)
    session = "/session/" + result["sessionId"]
    call(session + "/timeouts", {"script": 45000})
    reply({"ready": True})
    for line in sys.stdin:
        command = json.loads(line)
        mode = "async" if command.pop("async", False) else "sync"
        reply(call(session + "/execute/" + mode, command))
except Exception as error:
    reply({"error": str(error)})
    sys.exit(1)
finally:
    try:
        if session:
            call(session, method="DELETE")
    finally:
        driver.terminate()
        driver.wait(timeout=5)
