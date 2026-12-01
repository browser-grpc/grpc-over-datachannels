import Foundation

/// Client interceptors (Swift): install order, metadata
/// mutation, rejection before frames. Mirrors the other
/// languages' client interceptor tests.
func TestClientInterceptors() throws {
    let (a, b) = MemoryTransport.Pair()
    let server = Server()
    EchoGrpcDc.RegisterEchoServer(server, EchoServiceImpl())
    server.ServeTransport(b)
    let channel = Channel(a)
    let client = EchoGrpcDc.EchoClient(channel)

    var order: [String] = []
    channel.AddInterceptor { path, _ in
        order.append("first:\(path)")
    }
    channel.AddInterceptor { _, metadata in
        order.append("second")
        if metadata["x-block"] == "yes" {
            throw StatusException(Wire.CodeUnauthenticated, "blocked by client interceptor")
        }
        metadata["x-token"] = "from-interceptor"
    }

    let unary = try client.Unary(EchoRequest("hello", 0))
    try Check(unary.message == "echo: hello", "unary: \(unary)")
    try Check(order == ["first:/echo.Echo/Unary", "second"], "order: \(order)")

    do {
        _ = try client.Unary(EchoRequest("hello", 0), ["x-block": "yes"])
        try Check(false, "expected client interceptor rejection")
    } catch let e as StatusException {
        try Check(e.code == Wire.CodeUnauthenticated, "rejection code: \(e)")
        try Check(e.message == "blocked by client interceptor", "rejection message: \(e)")
    }

    order = []
    let stream = try client.ServerStream(EchoRequest("tick", 2))
    var n = 0
    while true {
        do {
            _ = try stream.Recv()
            n += 1
        } catch is EndOfStreamError {
            break
        }
    }
    try Check(n == 2, "server-stream count: \(n)")
    try Check(order == ["first:/echo.Echo/ServerStream", "second"], "stream order: \(order)")

    print("TestClientInterceptors OK")
}
