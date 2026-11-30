// Reversed differential (Swift): a mux client talks to a
// GENERATED grpc-dc Echo server served by
// ConnectMuxServer. The same Server also serves gRPC-DC
// on a second transport (dual registration). Client
// frames come from the Rust-core ConnectMux shim.
// Standalone compile (modulemap DcConnectC, like
// TestConnectMux). Prints TestConnectServer OK.

import Foundation

func check(_ ok: Bool, _ what: String) {
    if !ok {
        FileHandle.standardError.write("FAIL \(what)\n".data(using: .utf8)!)
        exit(1)
    }
}

@main
struct TestConnectServerMain {
    static func main() throws {
        try runTestConnectServer()
    }
}

func runTestConnectServer() throws {
let server = Server()
EchoGrpcDc.RegisterEchoServer(server, EchoServiceImpl())

// Dual registration: gRPC-DC endpoint on its own pair.
let (ga, gb) = MemoryTransport.Pair()
server.ServeTransport(gb)
let grpcClient = EchoGrpcDc.EchoClient(Channel(ga))
let grpcResp = try grpcClient.Unary(EchoRequest("hello", 0, 0))
check(grpcResp.message == "echo: hello", "grpc side unary: \(grpcResp.message)")

let (a, b) = MemoryTransport.Pair()
let muxServer = try ConnectMuxServer(server, b)
let serverThread = Thread {
    muxServer.Serve()
}
serverThread.start()

let client = try ConnectMux(clientSide: true)
let eventsLock = NSLock()
var events: [ConnectMux.Event] = []
let readerThread = Thread {
    while true {
        do {
            let ev = try client.OnMessage(try a.Recv())
            eventsLock.lock()
            events.append(ev)
            eventsLock.unlock()
        } catch {
            return
        }
    }
}
readerThread.start()

func collect(_ path: String, _ requests: [EchoRequest]) throws -> (out: [EchoResponse], end: String) {
    let (stream, frame) = try client.OpenStream(path, "streaming")
    try a.Send(frame)
    for req in requests {
        try a.Send(try client.Data(stream, req.MarshalDc()))
    }
    try a.Send(try client.HalfClose(stream))
    var out: [EchoResponse] = []
    var cursor = 0
    var waited = 0
    while true {
        eventsLock.lock()
        while cursor < events.count {
            let ev = events[cursor]
            cursor += 1
            if ev.stream != stream { continue }
            switch ev.kind {
            case "data":
                let resp = EchoResponse()
                resp.UnmarshalDc(ev.payload)
                out.append(resp)
            case "end":
                eventsLock.unlock()
                return (out, String(bytes: ev.payload, encoding: .utf8) ?? "")
            case "reset":
                FileHandle.standardError.write("FAIL stream reset\n".data(using: .utf8)!)
                exit(1)
            default:
                continue
            }
        }
        eventsLock.unlock()
        waited += 1
        if waited > 15000 {
            FileHandle.standardError.write("FAIL timed out collecting \(path)\n".data(using: .utf8)!)
            exit(1)
        }
        Thread.sleep(forTimeInterval: 0.001)
    }
}

var (out, end) = try collect("/echo.Echo/Unary", [EchoRequest("hello", 0, 0)])
check(out.count == 1 && out[0].message == "echo: hello", "connect unary")
check(end == "{}", "connect unary end: \(end)")

(out, end) = try collect("/echo.Echo/Unary", [EchoRequest("fail", 0, 0)])
check(out.isEmpty, "connect error no data")
check(end.contains("\"code\":\"invalid_argument\""), "connect error code: \(end)")
check(end.contains("asked to fail"), "connect error message: \(end)")

(out, end) = try collect("/echo.Echo/ServerStream", [EchoRequest("tick", 3, 0)])
check(out.map { $0.index } == [0, 1, 2], "connect server-stream")

(out, end) = try collect("/echo.Echo/ClientStream",
    [EchoRequest("a", 0, 0), EchoRequest("b", 0, 0), EchoRequest("c", 0, 0)])
check(out.count == 1 && out[0].message == "a+b+c" && out[0].index == 3, "connect client-stream")

(out, end) = try collect("/echo.Echo/Bidi",
    [EchoRequest("x", 0, 0), EchoRequest("y", 0, 0)])
check(out.map { $0.message } == ["x", "y"], "connect bidi")

(out, end) = try collect("/echo.Echo/Nope", [])
check(end.contains("\"code\":\"unimplemented\""), "unknown method: \(end)")

print("TestConnectServer OK")
}
