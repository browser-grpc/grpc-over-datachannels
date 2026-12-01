package tests

import kotlin.system.exitProcess

// Test runner: java -jar tests.jar <TestCodec|TestEcho|TestInterop|TestOracle|TestDynamic|TestBdd|TestDeadline|TestTracing|TestInlinePump>
fun main(args: Array<String>) {
    if (args.isEmpty()) {
        System.err.println("usage: tests <TestCodec|TestEcho|TestInterop|TestOracle|TestDynamic|TestBdd|TestDeadline|TestTracing|TestInlinePump>")
        exitProcess(2)
    }
    try {
        when (args[0]) {
            "TestStructCodec" -> testStructCodec()
            "TestCodec" -> testCodec()
            "TestEcho" -> testEcho()
            "TestInterop" -> testInterop()
            "TestOracle" -> testOracle()
            "TestDynamic" -> testDynamic()
            "TestBdd" -> testBdd()
            "TestDeadline" -> testDeadline()
            "TestTracing" -> testTracing()
            "TestInlinePump" -> testInlinePump()
            "TestPbMessages" -> testPbMessages()
            "TestBddSchemas" -> testBddSchemas()
            "TestSidecar" -> testSidecar()
            "TestKafkaE2E" -> testKafkaE2E()
            "TestKafkaNative" -> testKafkaNative()
            "TestConnectMux" -> testConnectMux()
            "TestConnectServerGenerated" -> testConnectServerGenerated()
            "TestClientInterceptors" -> testClientInterceptors()
            "TestConnectMuxParity" -> testConnectMuxParity()
            "TestEventBus" -> testEventBus()
            "TestInteropOracle" -> testInteropOracle()
            "TestInteropServerOracle" -> testInteropServerOracle()
            "TestHttp2Oracle" -> testHttp2Oracle()
            else -> {
                System.err.println("unknown test: ${args[0]}")
                exitProcess(2)
            }
        }
    } catch (e: Throwable) {
        e.printStackTrace()
        exitProcess(1)
    }
}
