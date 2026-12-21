"""Run over the existing local CI SSH link. Never log addresses or invitations."""
import ipaddress
import json
import os
import re
import select
import signal
import socket
import struct
import subprocess
import sys
import time


def command(*args):
    return subprocess.check_output(args, text=True, stderr=subprocess.PIPE).strip()


def interface(destination):
    route = command("route", "-n", "get", destination)
    return re.search(r"interface: (\S+)", route)[1]


def order():
    entries = command("networksetup", "-listnetworkserviceorder").splitlines()
    pairs = []
    for line, hardware in zip(entries, entries[1:]):
        name = re.fullmatch(r"\((\d+)\) (.+)", line)
        dev = re.search(r"Device: (.+)\)$", hardware)
        if name and dev:
            pairs.append((name[2], dev[1]))
        elif line.startswith("(*)"):
            raise RuntimeError("Disabled services require manual network selection")
    if not pairs:
        raise RuntimeError("Cannot determine network service order")
    return pairs


def prioritize():
    # Independent of the Node timer. EOF on SSH, expiry and signals all restore.
    origin = os.environ["SSH_CONNECTION"].split()[0]
    initial = order()
    if interface(origin) != "en0" or interface("default") != "en0":
        raise RuntimeError("Expected Ethernet on en0 for SSH and the default route")
    wifi = [pair for pair in initial if pair[1] == "en1" and pair[0] == "Wi-Fi"]
    if len(wifi) != 1 or not command("ipconfig", "getifaddr", "en1").startswith("172.20.10."):
        raise RuntimeError("Connect Wi-Fi on en1 to the iPhone hotspot first")

    def change(pairs):
        command("networksetup", "-ordernetworkservices", *[name for name, _ in pairs])
        for _ in range(25):
            time.sleep(.2)
            if order() == pairs and interface("default") == pairs[0][1] and interface(origin) == "en0":
                return
        raise RuntimeError("Cannot verify network service order and routes")

    def stop(*_):
        raise SystemExit(1)

    signals = (signal.SIGTERM, signal.SIGHUP, signal.SIGINT)
    for sig in signals:
        signal.signal(sig, stop)
    try:
        change(wifi + [pair for pair in initial if pair not in wifi])
        print("ready", flush=True)
        if not select.select([sys.stdin], [], [], 600)[0]:
            raise RuntimeError("Wi-Fi test window expired")
    finally:
        for sig in signals:
            signal.signal(sig, signal.SIG_IGN)
        change(initial)
        print("restored", flush=True)


def mapped(sock, name, port):
    address = socket.getaddrinfo(name, port, sock.family, socket.SOCK_DGRAM)[0][4]
    header = bytes.fromhex("2112a442") + os.urandom(12)
    sock.sendto(b"\x00\x01\x00\x00" + header, address)
    data, src = sock.recvfrom(2048)
    if src[:2] != address[:2] or data[:2] != b"\x01\x01" or data[4:20] != header:
        raise ValueError("unexpected binding response")
    offset = 20
    while offset + 4 <= len(data):
        kind, size = struct.unpack_from("!HH", data, offset)
        if kind == 32 and size in (8, 20):
            raw = data[offset+8:offset+4+size]
            ip = ipaddress.ip_address(bytes(x ^ y for x, y in zip(raw, header)))
            return str(ip), struct.unpack_from("!H", data, offset+6)[0] ^ 0x2112
        offset += 4 + ((size + 3) & ~3)
    raise ValueError("missing mapped address")


def probe(local=False):
    dst, key = json.loads(input())
    ip = ipaddress.ip_address(dst[0])
    if not ip.is_global or ip.is_multicast or not 1024 <= dst[1] <= 65535:
        raise ValueError("expected a public test endpoint")
    family = socket.AF_INET if ip.version == 4 else socket.AF_INET6
    with socket.socket(family, socket.SOCK_DGRAM) as sock:
        sock.settimeout(2)
        if local:
            if ip.version != 6:
                raise ValueError("expected a LAN IPv6 address")
            sock.connect(tuple(dst))
            first = sock.getsockname()[:2]
            if ipaddress.ip_address(first[0]) not in ipaddress.ip_network(str(ip) + "/64", strict=False):
                raise ValueError("expected a shared LAN prefix")
            stable = None
        else:
            first = mapped(sock, "stun.l.google.com", 19302)
            stable = first == mapped(sock, "stun.cloudflare.com", 3478)
        print(json.dumps([first, stable]), flush=True)
        if input() != "start":
            return
        packet = bytes.fromhex("001100082112a442" + key + "80220004000000")
        seen = set()
        begin = time.monotonic()
        for i in range(12):
            if local:
                sock.send(packet + bytes([i]))
            else:
                sock.sendto(packet + bytes([i]), tuple(dst))
            until = begin + (i + 1) * .12
            while time.monotonic() < until:
                sock.settimeout(max(.001, until - time.monotonic()))
                try:
                    data, src = sock.recvfrom(128)
                except socket.timeout:
                    break
                if src[:2] == tuple(dst) and data[:-1] == packet and data[-1] < 12:
                    seen.add(data[-1])
        print(len(seen), flush=True)


if __name__ == "__main__":
    if sys.argv[1] == "wifi":
        prioritize()
    elif sys.argv[1] == "lan":
        print(os.environ["SSH_CONNECTION"].split()[2])
    elif sys.argv[1] == "lan6":
        probe(local=True)
    elif sys.argv[1] == "probe":
        probe()
