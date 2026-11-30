// Reversed differential (Java): a mux client talks to a
// GENERATED grpc-dc Echo server served by
// ConnectMuxServer. The same Server also serves gRPC-DC
// on a second transport (dual registration). Client
// frames come from the Rust-core ConnectMux shim.
// Standalone: javac + java with GRPC_DC_CONNECT_JNI set.
// Prints TestConnectServer OK.

import echo.EchoGrpcDc;
import echo.EchoRequest;
import echo.EchoResponse;
import echo.EchoServiceImpl;
import grpcdc.Channel;
import grpcdc.ConnectMux;
import grpcdc.ConnectMuxServer;
import grpcdc.MemoryTransport;
import grpcdc.Server;
import grpcdc.Transport;

import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.BlockingQueue;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.TimeUnit;

public final class TestConnectServer {
    private TestConnectServer() {}

    private static void check(boolean ok, String what) {
        if (!ok) throw new AssertionError(what);
    }

    private record Collected(List<EchoResponse> out, String end) {}

    public static void main(String[] args) throws Exception {
        Server server = new Server();
        EchoGrpcDc.registerEchoServer(server, new EchoServiceImpl());

        // Dual registration: gRPC-DC endpoint on its own pair.
        Transport[] gpair = MemoryTransport.pair();
        server.serveTransport(gpair[1]);
        EchoGrpcDc.EchoClient grpcClient = new EchoGrpcDc.EchoClient(new Channel(gpair[0]));
        EchoResponse grpcResp = grpcClient.Unary(new EchoRequest("hello", 0, 0));
        check(grpcResp.message.equals("echo: hello"), "grpc side unary: " + grpcResp.message);

        Transport[] pair = MemoryTransport.pair();
        ConnectMuxServer muxServer = new ConnectMuxServer(server, pair[1]);
        Thread serverThread = new Thread(() -> {
            try {
                muxServer.serve();
            } catch (Exception e) {
                e.printStackTrace();
            }
        });
        serverThread.setDaemon(true);
        serverThread.start();

        ConnectMux client = new ConnectMux(true);
        BlockingQueue<ConnectMux.Event> events = new LinkedBlockingQueue<>();
        Thread reader = new Thread(() -> {
            try {
                while (true) {
                    events.offer(client.onMessage(pair[0].recv()));
                }
            } catch (Exception ignored) {
                // Transport closed at teardown.
            }
        });
        reader.setDaemon(true);
        reader.start();

        // unary + error
        Collected c = collect(client, pair[0], events, "/echo.Echo/Unary",
                List.of(new EchoRequest("hello", 0, 0)));
        check(c.out().size() == 1 && c.out().get(0).message.equals("echo: hello"),
                "connect unary: " + c.out());
        check(c.end().equals("{}"), "connect unary end: " + c.end());

        c = collect(client, pair[0], events, "/echo.Echo/Unary",
                List.of(new EchoRequest("fail", 0, 0)));
        check(c.out().isEmpty(), "connect error no data");
        check(c.end().contains("\"code\":\"invalid_argument\""), "connect error code: " + c.end());
        check(c.end().contains("asked to fail"), "connect error message: " + c.end());

        c = collect(client, pair[0], events, "/echo.Echo/ServerStream",
                List.of(new EchoRequest("tick", 3, 0)));
        check(c.out().size() == 3 && c.out().get(2).index == 2, "connect server-stream: " + c.out());

        c = collect(client, pair[0], events, "/echo.Echo/ClientStream",
                List.of(new EchoRequest("a", 0, 0), new EchoRequest("b", 0, 0), new EchoRequest("c", 0, 0)));
        check(c.out().size() == 1 && c.out().get(0).message.equals("a+b+c") && c.out().get(0).index == 3,
                "connect client-stream: " + c.out());

        c = collect(client, pair[0], events, "/echo.Echo/Bidi",
                List.of(new EchoRequest("x", 0, 0), new EchoRequest("y", 0, 0)));
        check(c.out().size() == 2 && c.out().get(1).message.equals("y"), "connect bidi: " + c.out());

        c = collect(client, pair[0], events, "/echo.Echo/Nope", List.of());
        check(c.end().contains("\"code\":\"unimplemented\""), "unknown method: " + c.end());

        client.close();
        System.out.println("TestConnectServer OK");
    }

    private static Collected collect(ConnectMux client, Transport transport,
            BlockingQueue<ConnectMux.Event> events, String path, List<EchoRequest> requests)
            throws Exception {
        ConnectMux.OpenResult opened = client.openStream(
                "{\"path\":\"" + path + "\",\"kind\":\"streaming\"}");
        int stream = opened.stream;
        transport.send(opened.frame);
        for (EchoRequest req : requests) {
            transport.send(client.data(stream, req.marshalDc()));
        }
        transport.send(client.halfClose(stream));
        List<EchoResponse> out = new ArrayList<>();
        while (true) {
            ConnectMux.Event ev = events.poll(15, TimeUnit.SECONDS);
            if (ev == null) throw new AssertionError("timed out collecting " + path);
            if (ev.stream != stream) continue;
            switch (ev.kind) {
                case ConnectMux.EVENT_DATA -> {
                    EchoResponse resp = new EchoResponse();
                    resp.unmarshalDc(ev.payload);
                    out.add(resp);
                }
                case ConnectMux.EVENT_END -> {
                    return new Collected(out, new String(ev.payload, StandardCharsets.UTF_8));
                }
                case ConnectMux.EVENT_RESET -> throw new AssertionError(
                        "stream reset: " + new String(ev.payload, StandardCharsets.UTF_8));
                default -> {}
            }
        }
    }
}
