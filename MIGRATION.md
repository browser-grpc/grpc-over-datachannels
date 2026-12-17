# Move one method at a time

Keep your existing endpoint available. Choose one idempotent read and record its responses, status codes, authorization decisions and timeout behavior. Generate both peers from the same schema. Use [Echo](QUICKSTART.md) to verify the transport before moving application logic.

## From gRPC-Web

Reuse the service and field numbers. Replace the browser transport for one method behind a flag. A grpc-dc client needs a peer that speaks the DataChannel framing. Keep the gRPC-Web proxy for clients still using HTTP. Move credentials into authenticated call metadata, enforce scopes on the peer and confirm that an expired token fails. Compare trailers and cancellation with the original method.

## From REST

Map a read such as GET /orders/42 to a unary call. Keep IDs as strings if leading zeros matter.

~~~proto
syntax = "proto3";
package orders;
message Lookup { string id = 1; }
message Order { string id = 1; string state = 2; }
service Orders { rpc Get(Lookup) returns (Order); }
~~~

Generate a starter with the browser generator. Return NOT_FOUND for a missing order and PERMISSION_DENIED for an authenticated caller without access. Compare both paths on a known order, a missing order and a forbidden order. Keep cacheable HTTP resources on their current path where appropriate.

## From WebSockets

Replace a request ID and message switch with typed RPC methods. Choose server streaming for a feed or bidi for an interactive session. Keep signaling separate from application data as in [the starter](examples/starter/). Set a limit on queued work. Give events stable IDs and resume from the last acknowledged ID after reconnect. Try interrupting a stream in [the two-tab lab](docs/app/lab.html).

## From existing gRPC services

Preserve protobuf compatibility. Reuse handler logic behind an adapter to the generated service interface. If the backend must stay on HTTP/2, terminate the DataChannel on a peer and forward calls through your existing gRPC client. Propagate deadlines, cancellation, identity and trailers in both directions. Test every streaming shape you use against the [behavior table](BDD.md).

## Roll out and roll back

Compare error rates and latency by transport without logging payloads. Test a second network, a forced relay, disabled UDP and expired credentials. Keep the old route until these checks pass. Switch new calls back if needed. Never automatically replay a write of unknown outcome. See [authentication](examples/rendezvous-auth/) and [relay setup](examples/relay/).
