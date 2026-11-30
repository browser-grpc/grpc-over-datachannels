package tests

import grpcdc.ConnectMux

import java.nio.charset.StandardCharsets

// dc-connect mux parity for Scala: the same conversation
// as the Rust/Go/Python/Ruby/JS mux tests, via the shared
// JVM JNI shim (grpcdc.ConnectMux over libdc_connect).
// Env-gated on GRPC_DC_CONNECT_JNI; skipped otherwise.

object TestConnectMux {
  private def check(ok: Boolean, what: String): Unit =
    if (!ok) throw new AssertionError(what)

  def run(): Unit = {
    val jni = System.getenv("GRPC_DC_CONNECT_JNI")
    if (jni == null || jni.isEmpty) {
      println("TestConnectMux SKIP (GRPC_DC_CONNECT_JNI not set)")
      return
    }
    val client = new ConnectMux(true)
    val server = new ConnectMux(false)
    try {
      val opened = client.openStream(
        "{\"path\":\"/eliza.v1.ElizaService/Chat\",\"kind\":\"streaming\"}")
      check(opened.stream == 1, "stream id")
      var ev = server.onMessage(opened.frame)
      check(ev.kind == ConnectMux.EVENT_HEADERS && ev.stream == 1, "headers event")
      check(new String(ev.payload, StandardCharsets.UTF_8).contains("ElizaService/Chat"), "headers path")

      ev = server.onMessage(client.data(1, "hello".getBytes(StandardCharsets.UTF_8)))
      check(ev.kind == ConnectMux.EVENT_DATA, "data kind")
      check(new String(ev.payload, StandardCharsets.UTF_8) == "hello", "data payload")

      ev = server.onMessage(client.halfClose(1))
      check(ev.kind == ConnectMux.EVENT_END, "half-close kind")

      ev = client.onMessage(server.data(1, "reply".getBytes(StandardCharsets.UTF_8)))
      check(new String(ev.payload, StandardCharsets.UTF_8) == "reply", "reply payload")

      ev = client.onMessage(server.end(1, "{}"))
      check(ev.kind == ConnectMux.EVENT_END, "end kind")

      check(ConnectMux.codeString(3) == "invalid_argument", "codeString")
      check(ConnectMux.codeFromString("unavailable") == 14, "codeFromString")
      check(ConnectMux.codeHttpStatus(5) == 404, "codeHttpStatus")
      println("TestConnectMux OK")
    } finally {
      client.close()
      server.close()
    }
  }
}
