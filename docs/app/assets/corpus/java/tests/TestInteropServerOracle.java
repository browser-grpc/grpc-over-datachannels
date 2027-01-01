package tests;

import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;

/**
 * Interop oracle, Direction B: the OFFICIAL interop clients
 * (grpc-java TestServiceClient, grpc-go interop-client, grpc-dart
 * interop-client) run the
 * canonical cases against the generated Java TestService server
 * (examples/InteropServerStdio.java +
 * examples/interop/InteropServiceImpl.java), reached over
 * HTTP/2 through oracle/bridge.mjs http2-to-dc. Skips when an
 * oracle binary or Node is unavailable (Dockerfile.ci builds
 * them). Mirrors js/test/interop_server_oracle.test.js.
 *
 * Excluded (oracle/interop/README.md): auth, soak.
 * cacheable_unary and the compression cases run only under the
 * Java client; ORCA cases only under the Go client.
 */
public final class TestInteropServerOracle {
    private TestInteropServerOracle() {}

    private static final List<String> CASES = List.of(
            "empty_unary",
            "large_unary",
            "client_streaming",
            "server_streaming",
            "ping_pong",
            "empty_stream",
            "custom_metadata",
            "status_code_and_message",
            "special_status_message",
            "unimplemented_method",
            "unimplemented_service",
            "cancel_after_begin",
            "cancel_after_first_response",
            "timeout_on_sleeping_server");

    private static final List<String> JAVA_ONLY_CASES = List.of(
            "cacheable_unary",
            "client_compressed_unary",
            "client_compressed_streaming",
            "server_compressed_unary",
            "server_compressed_streaming");

    private static final List<String> GO_ONLY_CASES = List.of(
            "orca_per_rpc",
            "orca_oob");

    private static void check(boolean condition, String what) {
        if (!condition) {
            throw new AssertionError(what);
        }
    }

    public static void main(String[] args) throws Exception {
        String cp = OracleProcess.classpath();
        if (cp == null) {
            System.out.println("TestInteropServerOracle SKIP (oracle not built)");
            return;
        }
        Path serverMain = OracleProcess.ROOT.resolve("java/build/grpc/testing/InteropServerStdio.class");
        if (!Files.exists(serverMain)) {
            System.out.println("TestInteropServerOracle SKIP (java server not built)");
            return;
        }
        int port = OracleProcess.freePort();
        try (var bridge = OracleProcess.listener("grpc.testing.InteropServerStdio", port)) {
            List<String> javaCases = new ArrayList<>(CASES);
            javaCases.addAll(JAVA_ONLY_CASES);
            for (String testCase : javaCases) {
                String out = OracleProcess.runClient(List.of(
                        OracleProcess.JAVA, "-cp", cp, "io.grpc.testing.integration.TestServiceClient",
                        "--server_host=127.0.0.1", "--server_port=" + port,
                        "--test_case=" + testCase, "--use_tls=false"), 120);
                check(out.contains("Test completed."),
                        "java case " + testCase + ": unexpected output: " + out);
                System.out.println("interop B case ok: " + testCase + " (java client)");
            }
            Path goClient = OracleProcess.ROOT.resolve("oracle/go-interop/interop-client");
            if (!Files.exists(goClient)) {
                System.out.println("TestInteropServerOracle GO SKIP (go client not built)");
            } else {
                List<String> goCases = new ArrayList<>(CASES);
                goCases.addAll(GO_ONLY_CASES);
                for (String testCase : goCases) {
                    List<String> argv = new ArrayList<>(List.of(
                            goClient.toString(),
                            "-server_host", "127.0.0.1",
                            "-server_port", Integer.toString(port),
                            "-test_case", testCase));
                    if (testCase.startsWith("orca")) {
                        argv.add("-service_config_json");
                        argv.add("{ \"loadBalancingConfig\": [{ \"test_backend_metrics_load_balancer\": {} }]}");
                    }
                    OracleProcess.runClient(argv, 120);
                    System.out.println("interop B case ok: " + testCase + " (go client)");
                }
            }
            Path dartClient = OracleProcess.ROOT.resolve("oracle/dart-interop/interop-client");
            if (!Files.exists(dartClient)) {
                System.out.println("TestInteropServerOracle DART SKIP (dart client not built)");
            } else {
                for (String testCase : CASES) {
                    String out = OracleProcess.runClient(List.of(
                            dartClient.toString(),
                            "-server_host", "127.0.0.1",
                            "-server_port", Integer.toString(port),
                            "-test_case", testCase), 120);
                    check(out.contains("Test completed."),
                            "dart case " + testCase + ": unexpected output: " + out);
                    System.out.println("interop B case ok: " + testCase + " (dart client)");
                }
            }
        }
        System.out.println("TestInteropServerOracle OK");
    }
}
