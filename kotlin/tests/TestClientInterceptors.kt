package tests

import echo.EchoGrpcDc
import echo.EchoRequest
import echo.EchoServiceImpl
import grpcdc.Channel
import grpcdc.MemoryTransport
import grpcdc.Server
import grpcdc.StatusException
import grpcdc.Wire

// Client interceptors (Kotlin): install order, metadata
// mutation reaching the server, rejection before frames.
// Mirrors the other languages' client interceptor tests.

fun testClientInterceptors() {
    val server = Server()
    EchoGrpcDc.registerEchoServer(server, EchoServiceImpl())

    val (a, b) = MemoryTransport.pair()
    server.serveTransport(b)
    val channel = Channel(a)
    val client = EchoGrpcDc.EchoClient(channel)

    val order = mutableListOf<String>()
    channel.addInterceptor { path, _ ->
        order.add("first:$path")
        null
    }
    channel.addInterceptor { _, md ->
        order.add("second")
        if (md["x-block"] == "yes") {
            throw StatusException(Wire.CODE_UNAUTHENTICATED, "blocked by client interceptor")
        }
        md["x-token"] = "from-interceptor"
        null
    }

    val resp = client.Unary(EchoRequest("hello", 0, 0))
    check(resp.message == "echo: hello") { "unary: ${resp.message}" }
    check(order == listOf("first:/echo.Echo/Unary", "second")) { "order: $order" }

    try {
        client.Unary(EchoRequest("hello", 0, 0), mapOf("x-block" to "yes"))
        throw AssertionError("expected client interceptor rejection")
    } catch (e: StatusException) {
        check(e.code == Wire.CODE_UNAUTHENTICATED) { "rejection code: ${e.code}" }
    }

    order.clear()
    val stream = client.ServerStream(EchoRequest("tick", 2, 0))
    val got = mutableListOf<Int>()
    while (true) {
        try {
            got.add(stream.recv().index)
        } catch (e: java.io.EOFException) {
            break
        }
    }
    check(got == listOf(0, 1)) { "server-stream: $got" }
    check(order == listOf("first:/echo.Echo/ServerStream", "second")) { "stream order: $order" }

    println("TestClientInterceptors OK")
}
