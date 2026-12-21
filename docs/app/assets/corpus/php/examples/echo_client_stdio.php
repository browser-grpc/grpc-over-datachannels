<?php
// Interop harness: the PHP echo client over stdio. Prints one line
// per call shape to stderr (stdout carries frames) and exits non-zero
// on any failure. Mirrors ruby/examples/echo_client_stdio.rb.

require_once __DIR__ . "/../grpcdc.php";
require_once __DIR__ . "/echo_grpc_dc.php";
require_once __DIR__ . "/echo_pb.php";
require_once __DIR__ . "/stdio.php";

function req(string $message, int $count = 0): \EchoPb\EchoRequest
{
    return new \EchoPb\EchoRequest($message, $count);
}

$transport ??= new StdioTransport(STDOUT, STDIN);
$output ??= STDERR;
$client = new \EchoGrpcDc\EchoClient(new \Grpcdc\Channel($transport));

$unary = $client->Unary(req("hello"));
fwrite($output, "unary=" . $unary->message . "\n");

$ticks = [];
foreach ($client->ServerStream(req("tick", 3))->iterate() as $r) {
    $ticks[] = $r->message . "#" . $r->index;
}
fwrite($output, "server_stream=" . implode(",", $ticks) . "\n");

$joined = $client->ClientStream([req("a"), req("b"), req("c")]);
fwrite($output, "client_stream=" . $joined->message . "\n");

$echoed = [];
foreach ($client->Bidi([req("x"), req("y")])->iterate() as $r) {
    $echoed[] = $r->message;
}
fwrite($output, "bidi=" . implode(",", $echoed) . "\n");

$md = $client->Unary(req("hello", 0), ["x-echo" => "meta"]);
fwrite($output, "metadata=" . $md->message . "\n");

try {
    $client->Unary(new \EchoPb\EchoRequest("slow", 0, 400), null, 0.05);
    fwrite($output, "deadline=no error\n");
} catch (\Grpcdc\StatusError $e) {
    fwrite($output, "deadline=" . $e->statusCode . "\n");
}

try {
    $client->Unary(req("fail"));
    fwrite($output, "error_case=no error\n");
    exit(1);
} catch (\Grpcdc\StatusError $e) {
    fwrite($output, "error_case=" . (string)$e . "\n");
}
