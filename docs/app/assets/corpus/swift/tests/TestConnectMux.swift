// dc-connect mux parity (Swift direct C ABI consumer):
// the same conversation as the Rust/Go/Python/Ruby/JS
// mux tests, driven straight through dc_connect.h via
// the DcConnectC module — no wrapper layer.
//
// Compile: swiftc swift/tests/TestConnectMux.swift \
//   -I <modulemap dir> -L <lib dir> -ldc_connect
// (modulemap: module DcConnectC [system] { header
// "crates/dc-connect-ffi/include/dc_connect.h" ... }).
// Prints TestConnectMux OK.

import Foundation
import DcConnectC

func check(_ ok: Bool, _ what: String) {
    if !ok {
        FileHandle.standardError.write("FAIL \(what)\n".data(using: .utf8)!)
        exit(1)
    }
}

func outFrame(_ n: Int64, _ buf: [UInt8]) -> [UInt8] {
    Array(buf[0..<Int(n)])
}

func onMessage(_ m: OpaquePointer, _ frame: [UInt8]) -> (kind: Int, stream: UInt32, payload: [UInt8]) {
    var stream: UInt32 = 0
    var kind: UInt8 = 0
    var out = [UInt8](repeating: 0, count: 8192)
    let n = frame.withUnsafeBufferPointer { fb in
        out.withUnsafeMutableBufferPointer { ob in
            dc_connect_mux_on_message(m, fb.baseAddress, fb.count, &stream, &kind, ob.baseAddress, ob.count)
        }
    }
    check(n >= 0, "on_message rc")
    return (Int(kind), stream, Array(out[0..<Int(n)]))
}

let client = dc_connect_mux_new(1)!
let server = dc_connect_mux_new(0)!
var buf = [UInt8](repeating: 0, count: 8192)
var stream: UInt32 = 0

let headers = "{\"path\":\"/eliza.v1.ElizaService/Chat\",\"kind\":\"streaming\"}"
var n = headers.withCString { hs in
    dc_connect_mux_open_stream(client, hs, &stream, &buf, buf.count)
}
check(n > 0 && stream == 1, "open_stream")
var ev = onMessage(server, outFrame(n, buf))
check(ev.kind == 1 && ev.stream == 1, "headers event")
check(String(bytes: ev.payload, encoding: .utf8)?.contains("ElizaService/Chat") == true, "headers path")

let hello = Array("hello".utf8)
n = hello.withUnsafeBufferPointer { hb in
    dc_connect_mux_data(client, 1, hb.baseAddress, hb.count, &buf, buf.count)
}
ev = onMessage(server, outFrame(n, buf))
check(ev.kind == 2 && ev.payload == hello, "data event")

n = dc_connect_mux_half_close(client, 1, &buf, buf.count)
ev = onMessage(server, outFrame(n, buf))
check(ev.kind == 3, "half-close event")

let reply = Array("reply".utf8)
n = reply.withUnsafeBufferPointer { rb in
    dc_connect_mux_data(server, 1, rb.baseAddress, rb.count, &buf, buf.count)
}
ev = onMessage(client, outFrame(n, buf))
check(ev.kind == 2 && ev.payload == reply, "reply event")

n = dc_connect_mux_end(server, 1, "{}", &buf, buf.count)
ev = onMessage(client, outFrame(n, buf))
check(ev.kind == 3, "end event")

check(String(cString: dc_connect_code_string(3)) == "invalid_argument", "code_string")
check(dc_connect_code_from_string("unavailable") == 14, "code_from_string")
check(dc_connect_code_http_status(5) == 404, "code_http_status")

dc_connect_mux_free(client)
dc_connect_mux_free(server)
print("TestConnectMux OK")
