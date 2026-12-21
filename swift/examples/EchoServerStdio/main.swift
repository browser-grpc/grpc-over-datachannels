import Foundation

// Interop harness: the Swift echo server over stdio. Other languages'
// tests spawn this binary and drive it with their clients, proving
// the runtimes interoperate on the same frames.
let transport = StdioTransport(writerFd: 1, readerFd: 0)
let server = Server()
let impl = EchoServiceImpl()
EchoGrpcDc.RegisterEchoServer(server, impl)
server.ServeTransport(transport)
// The transport reads a file descriptor directly. C stdio never sees EOF.
transport.waitForInputClose()
