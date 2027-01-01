# Verify gzip and ORCA interoperability

Run this at the repository root on Linux with Python 3, Node 22 or later,
Go 1.26, Dart 3.13.5, Maven and JDK 17. The first build needs access to
the dependency registries. Tests use local peers.

```sh
make -f oracle/interop/tests.mk test-interop-wire
```

The generated Python client calls the reference TestService on each peer.
The test records HTTP/2 DATA in the direction under test, reassembles
messages, and checks each compression flag, length, gzip stream and
decoded result. A valid header or an intact payload alone cannot pass.
The four gzip cases cover a unary request, a unary response, a stream
of requests and a stream of responses.

| Peer | What the test measures |
| --- | --- |
| grpc-go | The server registers gzip and mirrors request compression for its responses. The tests request gzip in both directions. |
| grpc-java | The stock service selects gzip for unary replies. Its default streaming reply is checked separately with identity encoding. |
| Java supplemental | A loopback fixture selects gzip before invoking the same upstream streaming handler. |
| grpc-dart | The original cases run through the DataChannel bridge without enabling extensions. |
| Dart supplemental | A separate loopback server starts with `--supplemental`. It registers grpc-dart’s gzip codec and adds a per-query ORCA trailer using the xDS protobuf. |

The per-query tests decode `endpoint-load-metrics-bin` and verify CPU and
memory utilization, request cost and the utilization map. These checks
do not establish general ORCA support in grpc-dart. The out-of-band
stream runs against grpc-go and a separate loopback server.

The extra peers are local test fixtures. They do not change the application
runtime. The command requires every peer to start. To rerun the tests with
previously built peers, use the same strict setting.

```sh
cd python
GRPC_DC_REQUIRE_ORACLE=1 python3 -m unittest discover -s tests -p test_interop_oracle.py -v
```
