# Learn grpc-dc

Start with [the quickstart](QUICKSTART.md). Run commands from the repository root in a POSIX shell with Node 22+, Git and protoc. The first nine lessons use Echo. Lessons 10–18 use local peers, test fixtures and codecs. The exercises explain when you need external services.

1. [Hello, RPC](examples/beginner/01/README.md)
2. [Write a schema](examples/beginner/02/README.md)
3. [Generate a client](examples/beginner/03/README.md)
4. [Implement a handler](examples/beginner/04/README.md)
5. [Server streaming](examples/beginner/05/README.md)
6. [Client streaming](examples/beginner/06/README.md)
7. [Bidirectional streaming](examples/beginner/07/README.md)
8. [Handle an error](examples/beginner/08/README.md)
9. [Deadlines and cancellation](examples/beginner/09/README.md)
10. [Call a native peer](examples/beginner/10/README.md)
11. [Exchange connection details](examples/beginner/11/README.md)
12. [Reach a peer behind NAT](examples/beginner/12/README.md)
13. [Authenticate and authorize](examples/beginner/13/README.md)
14. [Observe a slow call](examples/beginner/14/README.md)
15. [Publish and subscribe](examples/beginner/15/README.md)
16. [Encode a Kafka record](examples/beginner/16/README.md)
17. [Recover a connection](examples/beginner/17/README.md)
18. [Check a deployment](examples/beginner/18/README.md)

## Echo by language

Each project uses the matching language image to run Echo and the [shared behavior scenarios](BDD.md), including errors and cancellation. The image builds the runtime and toolchain dependencies. Run the command in the project README with Docker Compose v2. See the [CI runs](https://github.com/browser-grpc/grpc-over-datachannels/actions/workflows/ci.yml) for results on a particular commit.

| Project | Sources | Echo and scenarios | Browser or network labs |
|---|---|---|---|
| [C](examples/beginner/c/) | [Examples and tests](c/TESTS.md) | CI job | [Shared labs](examples/) |
| [C++](examples/beginner/cpp/) | [Examples and tests](cpp/TESTS.md) | CI job | [Shared labs](examples/) |
| [C#](examples/beginner/csharp/) | [Examples and tests](csharp/TESTS.md) | CI job | [Shared labs](examples/) |
| [Dart](examples/beginner/dart/) | [Examples and tests](dart/TESTS.md) | CI job | [Shared labs](examples/) |
| [Go](examples/beginner/go/) | [Examples and tests](go/TESTS.md) | CI job | [Shared labs](examples/) |
| [Java](examples/beginner/java/) | [Examples and tests](java/TESTS.md) | CI job | [Shared labs](examples/) |
| [JavaScript](examples/beginner/js/) | [Examples and tests](js/TESTS.md) | CI job | [Shared labs](examples/) |
| [Kotlin](examples/beginner/kotlin/) | [Examples and tests](kotlin/TESTS.md) | CI job | [Shared labs](examples/) |
| [Lua](examples/beginner/lua/) | [Examples and tests](lua/TESTS.md) | CI job | [Shared labs](examples/) |
| [PHP](examples/beginner/php/) | [Examples and tests](php/TESTS.md) | CI job | [Shared labs](examples/) |
| [Python](examples/beginner/python/) | [Examples and tests](python/TESTS.md) | CI job | [Shared labs](examples/) |
| [Ruby](examples/beginner/ruby/) | [Examples and tests](ruby/TESTS.md) | CI job | [Shared labs](examples/) |
| [Rust](examples/beginner/rust/) | [Examples and tests](rust/TESTS.md) | CI job | [Shared labs](examples/) |
| [Scala](examples/beginner/scala/) | [Examples and tests](scala/TESTS.md) | CI job | [Shared labs](examples/) |
| [Swift](examples/beginner/swift/) | [Examples and tests](swift/TESTS.md) | CI job | [Shared labs](examples/) |
| [Zig](examples/beginner/zig/) | [Examples and tests](zig/TESTS.md) | CI job | [Shared labs](examples/) |

## Four projects to run in a browser

Open a demo and use the two panels or split the session across two tabs in the same browser. Each peer can send and handle RPCs. For a local copy, download the source ZIP, unpack it and run `node start.mjs` with Node 22 or newer. Open the local address printed in the terminal.

| Demo | Try this | Read the schema |
|---|---|---|
| [Three in a row](https://browser-grpc.github.io/grpc-over-datachannels/play/game/) | Alternate turns and win with three adjacent marks. | [Move and turn validation](docs/play/game/session.proto) |
| [Peer chat](https://browser-grpc.github.io/grpc-over-datachannels/play/chat/) | Send a message from each side and check the receipts. | [Post and receipt](docs/play/chat/session.proto) |
| [File transfer](https://browser-grpc.github.io/grpc-over-datachannels/play/files/) | Send a file up to 1 MiB and compare the verified size. | [Client streaming](docs/play/files/session.proto) |
| [Shared notes](https://browser-grpc.github.io/grpc-over-datachannels/play/editor/) | Edit both drafts and publish one. Publishing the other detects the stale revision and preserves the draft. | [Revision checks](docs/play/editor/session.proto) |

For a transport experiment, [compare SCTP retry traffic under loss](BENCHMARKS.md#sctp-retry-traffic-under-repeatable-loss).
