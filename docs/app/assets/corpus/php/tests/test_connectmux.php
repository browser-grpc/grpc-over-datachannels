<?php
// dc-connect mux parity for the PHP FFI shim: the same
// conversation as the Rust/Go/Python/Ruby/JS mux tests.
// Env-gated on GRPC_DC_CONNECT_LIB; skipped otherwise.
//   GRPC_DC_CONNECT_LIB=.../libdc_connect.so \
//     php php/tests/test_connectmux.php

if (!getenv("GRPC_DC_CONNECT_LIB")) {
    echo "TestConnectMux SKIP (GRPC_DC_CONNECT_LIB not set)\n";
    exit(0);
}

require __DIR__ . "/../grpcdc/connectmux.php";

use Grpcdc\ConnectMux;

function check(bool $ok, string $what): void {
    if (!$ok) {
        fwrite(STDERR, "FAIL $what\n");
        exit(1);
    }
}

$client = new ConnectMux(true);
$server = new ConnectMux(false);
try {
    [$stream, $frame] = $client->openStream("/eliza.v1.ElizaService/Chat", "streaming");
    check($stream === 1, "stream id");
    $ev = $server->onMessage($frame);
    check($ev->kind === "headers" && $ev->stream === 1, "headers event");
    check(str_contains($ev->payload, "ElizaService/Chat"), "headers path");

    $ev = $server->onMessage($client->data($stream, "hello"));
    check($ev->kind === "data" && $ev->payload === "hello", "data event");

    $ev = $server->onMessage($client->halfClose($stream));
    check($ev->kind === "end", "half-close kind");

    $ev = $client->onMessage($server->data($stream, "reply"));
    check($ev->payload === "reply", "reply payload");

    $ev = $client->onMessage($server->end($stream, "{}"));
    check($ev->kind === "end", "end kind");

    check(ConnectMux::codeString(3) === "invalid_argument", "codeString");
    check(ConnectMux::codeFromString("unavailable") === 14, "codeFromString");
    check(ConnectMux::codeHttpStatus(5) === 404, "codeHttpStatus");
    echo "TestConnectMux OK\n";
} finally {
    $client->close();
    $server->close();
}
