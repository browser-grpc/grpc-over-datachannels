package tests

import echo.{EchoGrpcDc, EchoRequest, EchoResponse, EchoServiceImpl}
import grpcdc.{Channel, ConnectMux, ConnectMuxServer, MemoryTransport, Server}

import java.nio.charset.StandardCharsets
import java.util.concurrent.{LinkedBlockingQueue, TimeUnit}

// Reversed differential (Scala): a mux client talks to a
// GENERATED grpc-dc Echo server served by
// ConnectMuxServer. The same Server also serves gRPC-DC
// on a second transport (dual registration). Client
// frames come from the Rust-core ConnectMux shim.
// Env-gated on GRPC_DC_CONNECT_JNI; skipped otherwise.

object TestConnectServer {
  private def check(ok: Boolean, what: String): Unit =
    if (!ok) throw new AssertionError(what)

  def run(): Unit = {
    val jni = System.getenv("GRPC_DC_CONNECT_JNI")
    if (jni == null || jni.isEmpty) {
      println("TestConnectServer SKIP (GRPC_DC_CONNECT_JNI not set)")
      return
    }

    val server = new Server()
    EchoGrpcDc.registerEchoServer(server, new EchoServiceImpl())

    // Dual registration: gRPC-DC endpoint on its own pair.
    val (ga, gb) = MemoryTransport.pair()
    server.serveTransport(gb)
    val grpcClient = new EchoGrpcDc.EchoClient(new Channel(ga))
    val grpcResp = grpcClient.Unary(new EchoRequest("hello", 0, 0))
    check(grpcResp.message == "echo: hello", s"grpc side unary: ${grpcResp.message}")

    val (a, b) = MemoryTransport.pair()
    val muxServer = new ConnectMuxServer(server, b)
    val serverThread = new Thread(() => {
      try {
        muxServer.serve()
      } catch {
        case _: Exception => () // Transport closed at teardown.
      }
    })
    serverThread.setDaemon(true)
    serverThread.start()

    val client = new ConnectMux(true)
    val events = new LinkedBlockingQueue[ConnectMux.Event]()
    val reader = new Thread(() => {
      try {
        while (true) {
          events.offer(client.onMessage(a.recv()))
        }
      } catch {
        case _: Exception => () // Transport closed at teardown.
      }
    })
    reader.setDaemon(true)
    reader.start()

    def collect(path: String, requests: List[EchoRequest]): (List[EchoResponse], String) = {
      val opened = client.openStream(s"""{"path":"$path","kind":"streaming"}""")
      val stream = opened.stream
      a.send(opened.frame)
      for (req <- requests) {
        a.send(client.data(stream, req.marshalDc()))
      }
      a.send(client.halfClose(stream))
      val out = scala.collection.mutable.ListBuffer.empty[EchoResponse]
      while (true) {
        val ev = events.poll(15, TimeUnit.SECONDS)
        if (ev == null) throw new AssertionError(s"timed out collecting $path")
        if (ev.stream == stream) {
          ev.kind match {
            case ConnectMux.EVENT_DATA =>
              val resp = new EchoResponse()
              resp.unmarshalDc(ev.payload)
              out += resp
            case ConnectMux.EVENT_END =>
              return (out.toList, new String(ev.payload, StandardCharsets.UTF_8))
            case ConnectMux.EVENT_RESET =>
              throw new AssertionError(s"stream reset: ${new String(ev.payload, StandardCharsets.UTF_8)}")
            case _ => ()
          }
        }
      }
      throw new AssertionError("unreachable")
    }

    var (out, end) = collect("/echo.Echo/Unary", List(new EchoRequest("hello", 0, 0)))
    check(out.size == 1 && out.head.message == "echo: hello", s"connect unary: $out")
    check(end == "{}", s"connect unary end: $end")

    val errResult = collect("/echo.Echo/Unary", List(new EchoRequest("fail", 0, 0)))
    check(errResult._1.isEmpty, "connect error no data")
    check(errResult._2.contains("\"code\":\"invalid_argument\""), s"connect error code: ${errResult._2}")
    check(errResult._2.contains("asked to fail"), s"connect error message: ${errResult._2}")

    val ss = collect("/echo.Echo/ServerStream", List(new EchoRequest("tick", 3, 0)))
    check(ss._1.map(_.index) == List(0, 1, 2), s"connect server-stream: ${ss._1}")

    val cs = collect("/echo.Echo/ClientStream",
      List(new EchoRequest("a", 0, 0), new EchoRequest("b", 0, 0), new EchoRequest("c", 0, 0)))
    check(cs._1.size == 1 && cs._1.head.message == "a+b+c" && cs._1.head.index == 3,
      s"connect client-stream: ${cs._1}")

    val bidi = collect("/echo.Echo/Bidi",
      List(new EchoRequest("x", 0, 0), new EchoRequest("y", 0, 0)))
    check(bidi._1.map(_.message) == List("x", "y"), s"connect bidi: ${bidi._1}")

    val unknown = collect("/echo.Echo/Nope", List())
    check(unknown._2.contains("\"code\":\"unimplemented\""), s"unknown method: ${unknown._2}")

    client.close()
    println("TestConnectServer OK")
  }
}
