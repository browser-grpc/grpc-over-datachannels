<?php
require_once __DIR__ . "/../grpcdc.php";
require_once __DIR__ . "/echo_grpc_dc.php";
require_once __DIR__ . "/echo_service.php";

if (($argv[2] ?? "") === "rust") \Grpcdc\RustControl::enableBrowser();

class WorkerTransport extends \Grpcdc\Transport
{
    private $input;
    private $output;

    public function __construct()
    {
        $this->input = fopen("/dev/receive", "rb");
        $this->output = fopen("/dev/send", "wb");
    }

    public function send(string $data): void
    {
        fwrite($this->output, pack("N", strlen($data)) . $data);
    }

    public function recvMessage(): ?string
    {
        $size = unpack("N", fread($this->input, 4))[1];
        if (!$size) return null;
        $frame = "";
        while (strlen($frame) < $size) {
            $frame .= fread($this->input, $size - strlen($frame));
        }
        return $frame;
    }
}

$transport = new WorkerTransport();
$transport->inlineDispatch = true;
$output = fopen("/dev/report", "wb");
if ($argv[1] === "server") {
    $server = new \Grpcdc\Server();
    \EchoGrpcDc\registerEchoServer($server, new EchoService());
    $endpoint = $server->serveTransport($transport);
    fwrite($output, "ready\n");
    $server->serveForever($endpoint);
} else {
    require __DIR__ . "/echo_client_stdio.php";
}
