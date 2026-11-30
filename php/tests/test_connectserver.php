<?php
// Reversed differential (PHP): a mux client talks to a
// GENERATED grpc-dc Echo server served by
// ConnectMuxServer. The same Server also serves gRPC-DC
// on a second transport (dual registration). Client
// frames come from the Rust-core ConnectMux shim.
// Env-gated on GRPC_DC_CONNECT_LIB; skipped otherwise.

if (!getenv("GRPC_DC_CONNECT_LIB")) {
    echo "TestConnectServer SKIP (GRPC_DC_CONNECT_LIB not set)\n";
    exit(0);
}

require_once __DIR__ . "/../grpcdc.php";
require_once __DIR__ . "/../grpcdc/connectmux.php";
require_once __DIR__ . "/../examples/echo_grpc_dc.php";
require_once __DIR__ . "/../examples/echo_pb.php";
require_once __DIR__ . "/../examples/echo_service.php";
require_once __DIR__ . "/test_util.php";

use Grpcdc\ConnectMux;
use Grpcdc\ConnectMuxServer;

$server = new \Grpcdc\Server();
\EchoGrpcDc\registerEchoServer($server, new EchoService());

// Dual registration: gRPC-DC endpoint on its own pair.
[$ga, $gb] = \Grpcdc\memoryTransportPair();
$serverEp = $server->serveTransport($gb);
$channel = new \Grpcdc\Channel($ga);
T::wirePeerPumps($channel->endpoint, $serverEp);
$grpcClient = new \EchoGrpcDc\EchoClient($channel);
$grpcResp = $grpcClient->Unary(new \EchoPb\EchoRequest("hello", 0));
T::check($grpcResp->message === "echo: hello", "grpc side unary: {$grpcResp->message}");

[$a, $b] = \Grpcdc\memoryTransportPair();
$muxServer = new ConnectMuxServer($server, $b);
$client = new ConnectMux(true);

// Collect client-mux events by pumping the server and
// draining the client transport alternately.
$collect = function (string $path, array $payloads) use ($a, $client, $muxServer) {
    [$stream, $frame] = $client->openStream($path, "streaming");
    $a->send($frame);
    foreach ($payloads as $payload) {
        $a->send($client->data($stream, $payload));
    }
    $a->send($client->halfClose($stream));
    $out = [];
    for ($i = 0; $i < 10000; $i++) {
        $muxServer->pump();
        $raw = $a->recvMessage();
        if ($raw === null) {
            continue;
        }
        $ev = $client->onMessage($raw);
        if ($ev->stream !== $stream) {
            continue;
        }
        if ($ev->kind === "data") {
            $out[] = (new \EchoPb\EchoResponse())->unmarshalDc($ev->payload);
        } elseif ($ev->kind === "end") {
            return [$out, $ev->payload];
        } elseif ($ev->kind === "reset") {
            fwrite(STDERR, "FAIL stream reset: {$ev->payload}\n");
            exit(1);
        }
    }
    fwrite(STDERR, "FAIL timed out collecting $path\n");
    exit(1);
};

$req = fn(string $m, int $c = 0) => (new \EchoPb\EchoRequest($m, $c))->marshalDc();

[$out, $end] = $collect("/echo.Echo/Unary", [$req("hello")]);
T::check(count($out) === 1 && $out[0]->message === "echo: hello", "connect unary");
T::check($end === "{}", "connect unary end: $end");

[$out, $end] = $collect("/echo.Echo/Unary", [$req("fail")]);
T::check($out === [], "connect error no data");
$doc = json_decode($end, true);
T::check($doc["error"]["code"] === "invalid_argument", "connect error code: $end");
T::check($doc["error"]["message"] === "asked to fail", "connect error message: $end");

[$out, $end] = $collect("/echo.Echo/ServerStream", [$req("tick", 3)]);
T::check(array_map(fn($r) => $r->index, $out) === [0, 1, 2], "connect server-stream");

[$out, $end] = $collect("/echo.Echo/ClientStream", [$req("a"), $req("b"), $req("c")]);
T::check(count($out) === 1 && $out[0]->message === "a+b+c" && $out[0]->index === 3, "connect client-stream");

[$out, $end] = $collect("/echo.Echo/Bidi", [$req("x"), $req("y")]);
T::check(array_map(fn($r) => $r->message, $out) === ["x", "y"], "connect bidi");

[$out, $end] = $collect("/echo.Echo/Nope", []);
T::check(json_decode($end, true)["error"]["code"] === "unimplemented", "unknown method: $end");

$client->close();
echo "TestConnectServer OK\n";
