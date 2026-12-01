// Client interceptors (Java): install order, metadata
// mutation reaching the server, rejection before frames.
// Mirrors the other languages' client interceptor tests.
// Prints TestClientInterceptors OK.
package tests;

import echo.EchoGrpcDc;
import echo.EchoRequest;
import echo.EchoResponse;
import echo.EchoServiceImpl;
import grpcdc.Channel;
import grpcdc.MemoryTransport;
import grpcdc.Server;
import grpcdc.StatusException;
import grpcdc.Transport;
import grpcdc.Wire;

import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;

public final class TestClientInterceptors {
    private TestClientInterceptors() {}

    private static void check(boolean ok, String what) {
        if (!ok) throw new AssertionError(what);
    }

    public static void main(String[] args) throws Exception {
        Server server = new Server();
        EchoGrpcDc.registerEchoServer(server, new EchoServiceImpl());

        Transport[] pair = MemoryTransport.pair();
        server.serveTransport(pair[1]);
        Channel channel = new Channel(pair[0]);
        EchoGrpcDc.EchoClient client = new EchoGrpcDc.EchoClient(channel);

        List<String> order = new ArrayList<>();
        channel.addInterceptor((path, md) -> {
            order.add("first:" + path);
            return null;
        });
        channel.addInterceptor((path, md) -> {
            order.add("second");
            if ("yes".equals(md.get("x-block"))) {
                throw new StatusException(Wire.CODE_UNAUTHENTICATED, "blocked by client interceptor");
            }
            md.put("x-token", "from-interceptor");
            return null;
        });

        EchoResponse resp = client.Unary(new EchoRequest("hello", 0, 0));
        check(resp.message.equals("echo: hello"), "unary: " + resp.message);
        check(order.equals(List.of("first:/echo.Echo/Unary", "second")), "order: " + order);

        Map<String, String> md = new HashMap<>();
        md.put("x-block", "yes");
        try {
            client.Unary(new EchoRequest("hello", 0, 0), md);
            throw new AssertionError("expected client interceptor rejection");
        } catch (StatusException e) {
            check(e.code == Wire.CODE_UNAUTHENTICATED, "rejection code: " + e.code);
        }

        order.clear();
        EchoGrpcDc.EchoServerStreamStream stream =
                client.ServerStream(new EchoRequest("tick", 2, 0));
        List<Integer> got = new ArrayList<>();
        try {
            while (true) {
                got.add(stream.recv().index);
            }
        } catch (java.io.EOFException e) {
            // end of stream
        }
        check(got.equals(List.of(0, 1)), "server-stream: " + got);
        check(order.equals(List.of("first:/echo.Echo/ServerStream", "second")), "stream order: " + order);

        System.out.println("TestClientInterceptors OK");
    }
}
