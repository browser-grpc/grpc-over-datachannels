package tests

// Test runner: java -cp tests.jar:scala-library.jar tests.Main <TestCodec|TestEcho|TestInterop|TestOracle|TestDynamic|TestBdd|TestDeadline|TestTracing|TestPbMessages>
object Main {
  def main(args: Array[String]): Unit = {
    if (args.isEmpty) {
      System.err.println("usage: tests.Main <TestCodec|TestEcho|TestInterop|TestOracle|TestDynamic|TestBdd|TestDeadline|TestTracing|TestPbMessages>")
      System.exit(2)
    }
    try {
      args(0) match {
        case "TestStructCodec" => testStructCodec()
        case "TestCodec" => testCodec()
        case "TestEcho" => testEcho()
        case "TestEventBus" => TestEventBus.run()
        case "TestInterop" => testInterop()
        case "TestOracle" => testOracle()
        case "TestDynamic" => testDynamic()
        case "TestBdd" => testBdd()
        case "TestDeadline" => testDeadline()
        case "TestTracing" => testTracing()
        case "TestPbMessages" => testPbMessages()
        case "TestBddSchemas" => testBddSchemas()
        case "TestSidecar" => testSidecar()
        case "TestKafkaE2E" => testKafkaE2E()
        case "TestKafkaNative" => testKafkaNative()
        case "TestConnectMux" => TestConnectMux.run()
        case "TestConnectServerGenerated" => TestConnectServerGenerated.run()
        case "TestClientInterceptors" => TestClientInterceptors.run()
        case "TestConnectMuxParity" => TestConnectMuxParity.run()
        case "TestInteropOracle" => testInteropOracle()
        case "TestInteropServerOracle" => testInteropServerOracle()
        case "TestHttp2Oracle" => testHttp2Oracle()
        case other =>
          System.err.println(s"unknown test: $other")
          System.exit(2)
      }
    } catch {
      case e: Throwable =>
        e.printStackTrace()
        System.exit(1)
    }
  }
}
