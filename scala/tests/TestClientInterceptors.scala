package tests

import echo.{EchoGrpcDc, EchoRequest, EchoServiceImpl}
import grpcdc.{Channel, MemoryTransport, Server, StatusException, Wire}

// Client interceptors (Scala): install order, metadata
// mutation reaching the server, rejection before frames.
// Mirrors the other languages' client interceptor tests.

object TestClientInterceptors {
  private def check(ok: Boolean, what: String): Unit =
    if (!ok) throw new AssertionError(what)

  def run(): Unit = {
    val server = new Server()
    EchoGrpcDc.registerEchoServer(server, new EchoServiceImpl())

    val (a, b) = MemoryTransport.pair()
    server.serveTransport(b)
    val channel = new Channel(a)
    val client = new EchoGrpcDc.EchoClient(channel)

    val order = scala.collection.mutable.ListBuffer.empty[String]
    channel.addInterceptor { (path, _) =>
      order += s"first:$path"
      null
    }
    channel.addInterceptor { (_, md) =>
      order += "second"
      if (md.getOrElse("x-block", "") == "yes") {
        throw StatusException(Wire.CODE_UNAUTHENTICATED, "blocked by client interceptor")
      }
      md("x-token") = "from-interceptor"
      null
    }

    val resp = client.Unary(new EchoRequest("hello", 0, 0))
    check(resp.message == "echo: hello", s"unary: ${resp.message}")
    check(order.toList == List("first:/echo.Echo/Unary", "second"), s"order: $order")

    try {
      client.Unary(new EchoRequest("hello", 0, 0), Map("x-block" -> "yes"))
      throw new AssertionError("expected client interceptor rejection")
    } catch {
      case e: StatusException =>
        check(e.code == Wire.CODE_UNAUTHENTICATED, s"rejection code: ${e.code}")
    }

    order.clear()
    val stream = client.ServerStream(new EchoRequest("tick", 2, 0))
    val got = scala.collection.mutable.ListBuffer.empty[Int]
    var done = false
    while (!done) {
      try {
        got += stream.recv().index
      } catch {
        case _: java.io.EOFException => done = true
      }
    }
    check(got.toList == List(0, 1), s"server-stream: $got")
    check(order.toList == List("first:/echo.Echo/ServerStream", "second"), s"stream order: $order")

    println("TestClientInterceptors OK")
  }
}
