package tests;

import echo.EchoGrpcDc;
import echo.EchoRequest;
import echo.EchoResponse;
import grpcdc.StatusException;
import java.util.ArrayList;
import java.util.List;

/**
 * Oracle tests: the official grpc-java implementation, bridged over
 * TCP&lt;-&gt;DataChannel by ../../oracle/bridge.mjs, must agree with
 * this (generated) Java runtime on every case of the generated
 * scenario table (OracleScenarios, generated from
 * the oracle scenarios). Skips when the oracle or bridge are
 * unavailable (Dockerfile.ci provides both). Mirrors go/oracle_test.go.
 *
 * <p>Note the subject under test here is the NEW runtime in
 * java/grpcdc; the oracle in oracle/java is official grpc-java.
 */
public final class TestOracle {
    private TestOracle() {}

    static void check(boolean condition, String what) {
        if (!condition) {
            throw new AssertionError(what);
        }
    }

    private static String unmsg(String token) {
        return "-".equals(token) ? "" : token;
    }

    static void runScenarios(EchoGrpcDc.EchoClient client) throws Exception {
        for (Object[] row : OracleScenarios.CASES) {
            String kind = (String) row[0];
            String[] rawMessages = (String[]) row[1];
            int count = (Integer) row[2];
            int expectStatus = (Integer) row[3];
            List<String> messages = new ArrayList<>();
            for (String m : rawMessages) {
                messages.add(unmsg(m));
            }
            String line = kind + " " + String.join(" ", rawMessages);
            switch (kind) {
                case "UNARY" -> {
                    String message = messages.get(0);
                    try {
                        EchoResponse resp = client.Unary(new EchoRequest(message, 0, 0));
                        check(expectStatus < 0, line + ": expected failure, got " + resp);
                        check(resp.message.equals("echo: " + message) && resp.index == 0,
                                line + ": " + resp);
                    } catch (StatusException e) {
                        check(expectStatus >= 0 && e.code == expectStatus,
                                line + ": status " + e + ", want " + expectStatus);
                    }
                }
                case "SERVER_STREAM" -> {
                    String message = messages.get(0);
                    EchoGrpcDc.EchoServerStreamStream stream =
                            client.ServerStream(new EchoRequest(message, count, 0));
                    int got = 0;
                    while (true) {
                        EchoResponse resp;
                        try {
                            resp = stream.recv();
                        } catch (java.io.EOFException eof) {
                            break;
                        }
                        check(resp.message.equals(message) && resp.index == got,
                                line + ": " + resp + " at " + got);
                        got++;
                    }
                    check(got == count, line + ": got " + got + ", want " + count);
                }
                case "CLIENT_STREAM" -> {
                    List<EchoRequest> reqs = new ArrayList<>();
                    for (String m : messages) {
                        reqs.add(new EchoRequest(m, 0, 0));
                    }
                    EchoResponse resp = client.ClientStream(reqs);
                    check(resp.message.equals(String.join("+", messages)) && resp.index == messages.size(),
                            line + ": " + resp);
                }
                case "BIDI" -> {
                    List<EchoRequest> reqs = new ArrayList<>();
                    for (String m : messages) {
                        reqs.add(new EchoRequest(m, 0, 0));
                    }
                    EchoGrpcDc.EchoBidiStream stream = client.Bidi(reqs);
                    int got = 0;
                    while (true) {
                        EchoResponse resp;
                        try {
                            resp = stream.recv();
                        } catch (java.io.EOFException eof) {
                            break;
                        }
                        check(got < messages.size() && resp.message.equals(messages.get(got))
                                && resp.index == got, line + ": " + resp + " at " + got);
                        got++;
                    }
                    check(got == messages.size(), line + ": got " + got);
                }
                default -> throw new AssertionError("unknown scenario kind: " + kind);
            }
        }
    }

    public static void main(String[] args) throws Exception {
        String cp = OracleProcess.classpath();
        if (cp == null) {
            System.out.println("TestOracle SKIP (java oracle not built)");
            return;
        }
        OracleProcess.checkBothDirections(cp, "echo.EchoServerStdio",
                channel -> runScenarios(new EchoGrpcDc.EchoClient(channel)));
        System.out.println("TestOracle OK");
    }
}
