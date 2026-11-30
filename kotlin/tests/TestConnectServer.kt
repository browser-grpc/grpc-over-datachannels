package tests

import echo.EchoGrpcDc
import echo.EchoRequest
import echo.EchoResponse
import echo.EchoServiceImpl
import grpcdc.Channel
import grpcdc.ConnectMux
import grpcdc.ConnectMuxServer
import grpcdc.MemoryTransport
import grpcdc.Server
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit

// Reversed differential (Kotlin): a mux client talks to a
// GENERATED grpc-dc Echo server served by
// ConnectMuxServer. The same Server also serves gRPC-DC
// on a second transport (dual registration). Client
// frames come from the Rust-core ConnectMux shim.
// Env-gated on GRPC_DC_CONNECT_JNI; skipped otherwise.

fun testConnectServer() {
    val jni = System.getenv("GRPC_DC_CONNECT_JNI")
    if (jni.isNullOrEmpty()) {
        println("TestConnectServer SKIP (GRPC_DC_CONNECT_JNI not set)")
        return
    }

    val server = Server()
    EchoGrpcDc.registerEchoServer(server, EchoServiceImpl())

    // Dual registration: gRPC-DC endpoint on its own pair.
    val (ga, gb) = MemoryTransport.pair()
    server.serveTransport(gb)
    val grpcClient = EchoGrpcDc.EchoClient(Channel(ga))
    val grpcResp = grpcClient.Unary(EchoRequest("hello", 0, 0))
    check(grpcResp.message == "echo: hello") { "grpc side unary: ${grpcResp.message}" }

    val (a, b) = MemoryTransport.pair()
    val muxServer = ConnectMuxServer(server, b)
    val serverThread = Thread {
        try {
            muxServer.serve()
        } catch (e: Exception) {
            // Transport closed at teardown.
        }
    }
    serverThread.isDaemon = true
    serverThread.start()

    val client = ConnectMux(true)
    val events = LinkedBlockingQueue<ConnectMux.Event>()
    val reader = Thread {
        try {
            while (true) {
                events.offer(client.onMessage(a.recv()))
            }
        } catch (e: Exception) {
            // Transport closed at teardown.
        }
    }
    reader.isDaemon = true
    reader.start()

    fun collect(path: String, requests: List<EchoRequest>): Pair<List<EchoResponse>, String> {
        val opened = client.openStream("{\"path\":\"$path\",\"kind\":\"streaming\"}")
        val stream = opened.stream
        a.send(opened.frame)
        for (req in requests) {
            a.send(client.data(stream, req.marshalDc()))
        }
        a.send(client.halfClose(stream))
        val out = mutableListOf<EchoResponse>()
        while (true) {
            val ev = events.poll(15, TimeUnit.SECONDS)
                ?: throw AssertionError("timed out collecting $path")
            if (ev.stream != stream) continue
            when (ev.kind) {
                ConnectMux.EVENT_DATA -> {
                    val resp = EchoResponse()
                    resp.unmarshalDc(ev.payload)
                    out.add(resp)
                }
                ConnectMux.EVENT_END -> return out to String(ev.payload, Charsets.UTF_8)
                ConnectMux.EVENT_RESET ->
                    throw AssertionError("stream reset: ${String(ev.payload, Charsets.UTF_8)}")
                else -> Unit
            }
        }
    }

    var (out, end) = collect("/echo.Echo/Unary", listOf(EchoRequest("hello", 0, 0)))
    check(out.size == 1 && out[0].message == "echo: hello") { "connect unary: $out" }
    check(end == "{}") { "connect unary end: $end" }

    val errResult = collect("/echo.Echo/Unary", listOf(EchoRequest("fail", 0, 0)))
    check(errResult.first.isEmpty()) { "connect error no data" }
    check(errResult.second.contains("\"code\":\"invalid_argument\"")) { "connect error code: ${errResult.second}" }
    check(errResult.second.contains("asked to fail")) { "connect error message: ${errResult.second}" }

    val ss = collect("/echo.Echo/ServerStream", listOf(EchoRequest("tick", 3, 0)))
    check(ss.first.map { it.index } == listOf(0, 1, 2)) { "connect server-stream: ${ss.first}" }

    val cs = collect("/echo.Echo/ClientStream",
        listOf(EchoRequest("a", 0, 0), EchoRequest("b", 0, 0), EchoRequest("c", 0, 0)))
    check(cs.first.size == 1 && cs.first[0].message == "a+b+c" && cs.first[0].index == 3) {
        "connect client-stream: ${cs.first}"
    }

    val bidi = collect("/echo.Echo/Bidi",
        listOf(EchoRequest("x", 0, 0), EchoRequest("y", 0, 0)))
    check(bidi.first.map { it.message } == listOf("x", "y")) { "connect bidi: ${bidi.first}" }

    val unknown = collect("/echo.Echo/Nope", listOf())
    check(unknown.second.contains("\"code\":\"unimplemented\"")) { "unknown method: ${unknown.second}" }

    client.close()
    println("TestConnectServer OK")
}
