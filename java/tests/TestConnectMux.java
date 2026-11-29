// dc-connect mux parity for the Java JNI shim: the same
// conversation as the Rust/Go/Python/Ruby/JS mux tests.
// Standalone: javac + java with GRPC_DC_CONNECT_JNI set
// (see java/jni/connect_jni.c for the build). Prints
// TestConnectMux OK.

import grpcdc.ConnectMux;

import java.nio.charset.StandardCharsets;

public final class TestConnectMux {
    private TestConnectMux() {}

    private static void check(boolean ok, String what) {
        if (!ok) throw new AssertionError(what);
    }

    public static void main(String[] args) {
        ConnectMux client = new ConnectMux(true);
        ConnectMux server = new ConnectMux(false);
        try {
            ConnectMux.OpenResult opened = client.openStream(
                "{\"path\":\"/eliza.v1.ElizaService/Chat\",\"kind\":\"streaming\"}");
            check(opened.stream == 1, "stream id");
            ConnectMux.Event ev = server.onMessage(opened.frame);
            check(ev.kind == ConnectMux.EVENT_HEADERS && ev.stream == 1, "headers event");
            check(new String(ev.payload, StandardCharsets.UTF_8).contains("ElizaService/Chat"),
                "headers path");

            ev = server.onMessage(client.data(1, "hello".getBytes(StandardCharsets.UTF_8)));
            check(ev.kind == ConnectMux.EVENT_DATA, "data kind");
            check(new String(ev.payload, StandardCharsets.UTF_8).equals("hello"), "data payload");

            ev = server.onMessage(client.halfClose(1));
            check(ev.kind == ConnectMux.EVENT_END, "half-close kind");

            ev = client.onMessage(server.data(1, "reply".getBytes(StandardCharsets.UTF_8)));
            check(new String(ev.payload, StandardCharsets.UTF_8).equals("reply"), "reply payload");

            ev = client.onMessage(server.end(1, "{}"));
            check(ev.kind == ConnectMux.EVENT_END, "end kind");

            check(ConnectMux.codeString(3).equals("invalid_argument"), "codeString");
            check(ConnectMux.codeFromString("unavailable") == 14, "codeFromString");
            check(ConnectMux.codeHttpStatus(5) == 404, "codeHttpStatus");
            System.out.println("TestConnectMux OK");
        } finally {
            client.close();
            server.close();
        }
    }
}
