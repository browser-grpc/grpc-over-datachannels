package tests

import grpcdc.ConnectMux

// dc-connect mux parity for Kotlin: the same conversation
// as the Rust/Go/Python/Ruby/JS mux tests, via the shared
// JVM JNI shim (grpcdc.ConnectMux over libdc_connect).
// Env-gated on GRPC_DC_CONNECT_JNI; skipped otherwise.

fun testConnectMux() {
    val jni = System.getenv("GRPC_DC_CONNECT_JNI")
    if (jni.isNullOrEmpty()) {
        println("TestConnectMux SKIP (GRPC_DC_CONNECT_JNI not set)")
        return
    }
    val client = ConnectMux(true)
    val server = ConnectMux(false)
    try {
        val opened = client.openStream(
            "{\"path\":\"/eliza.v1.ElizaService/Chat\",\"kind\":\"streaming\"}")
        check(opened.stream == 1) { "stream id" }
        var ev = server.onMessage(opened.frame)
        check(ev.kind == ConnectMux.EVENT_HEADERS && ev.stream == 1) { "headers event" }
        check(String(ev.payload, Charsets.UTF_8).contains("ElizaService/Chat")) { "headers path" }

        ev = server.onMessage(client.data(1, "hello".toByteArray(Charsets.UTF_8)))
        check(ev.kind == ConnectMux.EVENT_DATA) { "data kind" }
        check(String(ev.payload, Charsets.UTF_8) == "hello") { "data payload" }

        ev = server.onMessage(client.halfClose(1))
        check(ev.kind == ConnectMux.EVENT_END) { "half-close kind" }

        ev = client.onMessage(server.data(1, "reply".toByteArray(Charsets.UTF_8)))
        check(String(ev.payload, Charsets.UTF_8) == "reply") { "reply payload" }

        ev = client.onMessage(server.end(1, "{}"))
        check(ev.kind == ConnectMux.EVENT_END) { "end kind" }

        check(ConnectMux.codeString(3) == "invalid_argument") { "codeString" }
        check(ConnectMux.codeFromString("unavailable") == 14) { "codeFromString" }
        check(ConnectMux.codeHttpStatus(5) == 404) { "codeHttpStatus" }
        println("TestConnectMux OK")
    } finally {
        client.close()
        server.close()
    }
}
