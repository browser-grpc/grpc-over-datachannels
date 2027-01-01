package tests;

import echo.EchoGrpcDc;
import echo.EchoRequest;
import echo.EchoResponse;
import grpcdc.Channel;
import grpcdc.Http2Transport;
import java.io.BufferedReader;
import java.io.FileInputStream;
import java.io.IOException;
import java.io.StringReader;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.KeyStore;
import java.security.cert.CertificateFactory;
import java.security.cert.X509Certificate;
import javax.net.ssl.SSLContext;
import javax.net.ssl.TrustManagerFactory;

/**
 * HTTP/2 oracle: the generated grpcdc.Http2Transport dials the
 * official grpc-java OracleServer directly over TCP (no bridge) —
 * the Java end of the generated HTTP/2 client support. Plus a TLS
 * leg against the Node fixture (js/test/http2_tls_fixture.mjs,
 * ALPN h2). Skips when the oracle or fixtures are unavailable.
 * Mirrors go/http2_oracle_test.go.
 */
public final class TestHttp2Oracle {
    private TestHttp2Oracle() {}

    private static void check(boolean condition, String what) {
        if (!condition) {
            throw new AssertionError(what);
        }
    }

    // Exercise the announcement contract even on hosts without grpc-java.
    private static void checkReadiness() throws IOException {
        String banner = "Picked up JAVA_TOOL_OPTIONS: -Dprobe=READY\nREADY 4567\n";
        String expected = "READY 456";
        try (var input = new BufferedReader(new StringReader(banner + expected + "\ntrailing\n"))) {
            check(OracleProcess.readAnnouncement(input, expected::equals).equals(expected), "wrong port");
            check("trailing".equals(input.readLine()), "unexpected extra read");
        }
        try (var input = new BufferedReader(new StringReader(banner))) {
            OracleProcess.readAnnouncement(input, expected::equals);
            throw new AssertionError("missing server accepted");
        } catch (IOException ok) {
            // The process closed its stream before the requested port was ready.
        }
    }

    public static void main(String[] args) throws Exception {
        checkReadiness();
        String resets = System.getenv("GRPC_DC_HTTP2_RESETS");
        if (resets != null) {
            String[] cases = resets.split(",");
            var transport = Http2Transport.dial(cases[0]);
            try {
                var client = new EchoGrpcDc.EchoClient(new Channel(transport));
                for (int i = 1; i < cases.length; i++) {
                    try {
                        client.Unary(new EchoRequest("reset", 0, 0));
                        throw new AssertionError("missing HTTP/2 reset");
                    } catch (grpcdc.StatusException e) {
                        check(e.code == Integer.parseInt(cases[i]), "reset " + i + ": " + e);
                    }
                }
            } finally {
                transport.close();
            }
        }
        String cp = OracleProcess.classpath();
        if (cp == null) {
            System.out.println("TestHttp2Oracle SKIP (oracle not built)");
            return;
        }
        int port = OracleProcess.freePort();
        try (var server = OracleProcess.server(cp, port)) {
            Http2Transport transport = Http2Transport.dial("127.0.0.1:" + port);
            try {
                EchoGrpcDc.EchoClient client = new EchoGrpcDc.EchoClient(new Channel(transport));
                TestOracle.runScenarios(client);
                // Echoed initial metadata proves HEADERS metadata
                // made the round trip.
                EchoResponse md = client.Unary(new EchoRequest("hello", 0, 0),
                        java.util.Map.of("x-echo", "mval"));
                check(md.message.equals("echo: hello [mval]"), "metadata echo: " + md.message);
                // 200 responses x 1500-byte payloads: comfortably
                // past several 64KiB flow-control windows, so the
                // call only completes if stream/connection
                // WINDOW_UPDATE accounting replenishes.
                String big = "y".repeat(1500);
                var stream = client.ServerStream(new EchoRequest(big, 200, 0));
                int got = 0;
                while (true) {
                    EchoResponse resp;
                    try {
                        resp = stream.recv();
                    } catch (java.io.EOFException eof) {
                        break;
                    }
                    check(resp.message.equals(big) && resp.index == got, "flow: " + got);
                    got++;
                }
                check(got == 200, "flow: got " + got + ", want 200");
            } finally {
                transport.close();
            }
        }
        tlsLeg();
        System.out.println("TestHttp2Oracle OK");
    }

    private static void tlsLeg() throws Exception {
        Path fixture = OracleProcess.ROOT.resolve("js/test/http2_tls_fixture.mjs");
        if (!Files.exists(fixture)) {
            System.out.println("TestHttp2Oracle TLS SKIP (fixture missing)");
            return;
        }
        try (var proc = OracleProcess.tls(fixture)) {
            String[] fields = proc.announcement().split(" ", 3);
            int port = Integer.parseInt(fields[1]);
            Path certPath = Path.of(fields[2]);
            CertificateFactory cf = CertificateFactory.getInstance("X.509");
            X509Certificate cert;
            try (FileInputStream fis = new FileInputStream(certPath.toFile())) {
                cert = (X509Certificate) cf.generateCertificate(fis);
            }
            KeyStore ks = KeyStore.getInstance(KeyStore.getDefaultType());
            ks.load(null, null);
            ks.setCertificateEntry("fixture", cert);
            TrustManagerFactory tmf = TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm());
            tmf.init(ks);
            SSLContext context = SSLContext.getInstance("TLS");
            context.init(null, tmf.getTrustManagers(), null);
            Http2Transport transport = Http2Transport.dialTls("localhost:" + port, context, "localhost");
            try {
                EchoGrpcDc.EchoClient client = new EchoGrpcDc.EchoClient(new Channel(transport));
                EchoResponse resp = client.Unary(new EchoRequest("hello", 0, 0));
                check(resp.message.equals("echo: hello"), "tls unary: " + resp.message);
            } finally {
                transport.close();
            }
        }
    }
}
