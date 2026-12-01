import Foundation

// Test runner: ./tests <TestCodec|TestEcho|TestInterop|TestOracle|TestDynamic|TestBdd|TestDeadline|TestTracing|TestInlinePump>
let args = CommandLine.arguments
if args.count < 2 {
    FileHandle.standardError.write("usage: tests <TestCodec|TestEcho|TestInterop|TestOracle|TestDynamic|TestBdd|TestDeadline|TestTracing|TestInlinePump>\n".data(using: .utf8)!)
    exit(2)
}
do {
    switch args[1] {
    case "TestStructCodec": try TestStructCodec()
    case "TestClientInterceptors": try TestClientInterceptors()
    case "TestCodec": try TestCodec()
    case "TestEcho": try TestEcho()
    case "TestEventBus": try TestEventBus()
    case "TestInterop": try TestInterop()
    case "TestInteropOracle": try TestInteropOracle()
    case "TestOracle": try TestOracle()
    case "TestInteropServerOracle": try TestInteropServerOracle()
    case "TestHttp2Oracle": try TestHttp2Oracle()
    case "TestDynamic": try TestDynamic()
    case "TestBdd": try TestBdd()
    case "TestDeadline": try TestDeadline()
    case "TestTracing": try TestTracing()
    case "TestInlinePump": try TestInlinePump()
    case "TestPbMessages": try TestPbMessages()
    case "TestBddSchemas": try TestBddSchemas()
    case "TestSidecar": try TestSidecar()
    case "TestKafkaE2E": try TestKafkaE2E()
    default:
        FileHandle.standardError.write("unknown test: \(args[1])\n".data(using: .utf8)!)
        exit(2)
    }
} catch {
    FileHandle.standardError.write("\(error)\n".data(using: .utf8)!)
    exit(1)
}
