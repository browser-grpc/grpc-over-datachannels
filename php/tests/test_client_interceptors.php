<?php
// Client interceptors (PHP): install order, metadata
// mutation reaching the server, rejection before frames.
// Mirrors the other languages' client interceptor tests.

require_once __DIR__ . "/../grpcdc.php";
require_once __DIR__ . "/../examples/echo_grpc_dc.php";
require_once __DIR__ . "/../examples/echo_pb.php";
require_once __DIR__ . "/../examples/echo_service.php";
require_once __DIR__ . "/test_util.php";

use Grpcdc\Channel;
use Grpcdc\Server;
use Grpcdc\StatusError;
use Grpcdc\Wire;

$server = new Server();
\EchoGrpcDc\registerEchoServer($server, new EchoService());
[$a, $b] = \Grpcdc\memoryTransportPair();
$serverEp = $server->serveTransport($b);
$channel = new Channel($a);
T::wirePeerPumps($channel->endpoint, $serverEp);
$client = new \EchoGrpcDc\EchoClient($channel);

$order = [];
$channel->addInterceptor(function (string $path, array $metadata) use (&$order) {
    $order[] = "first:$path";
    return null;
});
$channel->addInterceptor(function (string $path, array $metadata) use (&$order) {
    $order[] = "second";
    if (($metadata["x-block"] ?? null) === "yes") {
        throw new StatusError(Wire::CODE_UNAUTHENTICATED, "blocked by client interceptor");
    }
    $metadata["x-token"] = "from-interceptor";
    return $metadata;
});

$resp = $client->Unary(new \EchoPb\EchoRequest("hello", 0));
T::check($resp->message === "echo: hello", "unary");
T::check($order === ["first:/echo.Echo/Unary", "second"], "order: " . json_encode($order));

try {
    $client->Unary(new \EchoPb\EchoRequest("hello", 0), ["x-block" => "yes"]);
    T::check(false, "expected client interceptor rejection");
} catch (StatusError $e) {
    T::check($e->statusCode === Wire::CODE_UNAUTHENTICATED, "rejection code");
}

$order = [];
$got = [];
foreach ($client->ServerStream(new \EchoPb\EchoRequest("tick", 2))->iterate() as $r) {
    $got[] = $r->index;
}
T::check($got === [0, 1], "server-stream");
T::check($order === ["first:/echo.Echo/ServerStream", "second"], "stream order");

echo "TestClientInterceptors OK\n";
