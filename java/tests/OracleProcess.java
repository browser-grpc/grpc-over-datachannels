package tests;

import echo.StdioTransport;
import grpcdc.Channel;
import java.io.BufferedReader;
import java.io.File;
import java.io.IOException;
import java.net.ServerSocket;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeUnit;
import java.util.function.Predicate;

/** Shared process lifecycle for the direct, bridged and dynamic Java oracle tests. */
final class OracleProcess implements AutoCloseable {
    static final Path ROOT = Path.of("..").toAbsolutePath().normalize();
    static final String JAVA = Path.of(System.getProperty("java.home"), "bin", "java").toString();
    private static final String BRIDGE = ROOT.resolve("oracle/bridge.mjs").toString();
    private final Process child;
    private final CompletableFuture<String> ready = new CompletableFuture<>();

    private OracleProcess(ProcessBuilder command) throws IOException {
        child = command.start();
    }

    static String classpath() throws IOException {
        Path target = ROOT.resolve("oracle/java/target");
        Path cp = target.resolve("cp.txt");
        if (!Files.isRegularFile(cp) || !Files.isDirectory(target.resolve("classes"))) return null;
        return target.resolve("classes") + File.pathSeparator + Files.readString(cp).strip();
    }

    static int freePort() throws IOException {
        try (ServerSocket socket = new ServerSocket(0)) {
            return socket.getLocalPort();
        }
    }

    // The JVM may write several lines before the server announces its port.
    static String readAnnouncement(BufferedReader reader, Predicate<String> matches) throws IOException {
        for (String line; (line = reader.readLine()) != null; ) {
            if (matches.test(line)) return line;
        }
        throw new IOException("Oracle exited before readiness");
    }

    // Leave binary bridge stdout alone. Only the Node TLS fixture announces
    // on stdout. Drain diagnostics throughout the lifetime of the child.
    private static OracleProcess launch(ProcessBuilder command, boolean stdout,
                                        Predicate<String> matches) throws Exception {
        var proc = new OracleProcess(command);
        try {
            Thread drain = new Thread(() -> {
                try (var lines = stdout ? proc.child.inputReader(StandardCharsets.UTF_8)
                                        : proc.child.errorReader(StandardCharsets.UTF_8)) {
                    proc.ready.complete(readAnnouncement(lines, matches));
                    while (lines.readLine() != null) { /* drain */ }
                } catch (Exception error) {
                    proc.ready.completeExceptionally(error);
                }
            }, "oracle readiness");
            drain.setDaemon(true);
            drain.start();
            proc.ready.get(30, TimeUnit.SECONDS);
            return proc;
        } catch (Exception | Error error) {
            try {
                proc.close();
            } catch (IOException cleanup) {
                error.addSuppressed(cleanup);
            }
            throw error;
        }
    }

    private static OracleProcess launch(String expected, String... argv) throws Exception {
        return launch(new ProcessBuilder(argv), false, expected::equals);
    }

    static OracleProcess tls(Path fixture) throws Exception {
        return launch(new ProcessBuilder("node", fixture.toString()).redirectError(ProcessBuilder.Redirect.INHERIT),
                true, line -> line.matches("READY [1-9][0-9]{0,4} .+"));
    }

    String announcement() {
        return ready.join();
    }

    static OracleProcess server(String cp, int port) throws Exception {
        return launch("READY " + port, JAVA, "-cp", cp, "dc.oracle.OracleServer", Integer.toString(port));
    }

    // The existing bridge accepts one shell command. Preserve the JVM and
    // classpath as single arguments even in a checkout with spaces.
    private static String quote(String arg) {
        if (File.separatorChar == '\\') return "\"" + arg + "\"";
        return "'" + arg.replace("'", "'\\''") + "'";
    }

    static OracleProcess listener(String main, int port) throws Exception {
        String target = quote(JAVA) + " -cp " + quote(System.getProperty("java.class.path")) + " " + quote(main);
        return launch("bridge http2-to-dc listening on " + port,
                "node", BRIDGE, "http2-to-dc", "--port", Integer.toString(port), "--target-cmd", target);
    }

    // Drain the output concurrently so a blocking read cannot bypass the
    // client's timeout and a full pipe cannot keep a successful child alive.
    static String runClient(List<String> argv, long timeoutSeconds) throws Exception {
        try (var proc = new OracleProcess(new ProcessBuilder(argv).redirectErrorStream(true))) {
            Process client = proc.child;
            var result = new CompletableFuture<String>();
            Thread drain = new Thread(() -> {
                try (var stream = client.getInputStream()) {
                    int limit = 1024 * 1024;
                    byte[] bytes = stream.readNBytes(limit + 1);
                    if (bytes.length > limit) {
                        result.completeExceptionally(new IOException("Oracle client output exceeded 1 MiB"));
                        client.destroyForcibly();
                    } else {
                        result.complete(new String(bytes, StandardCharsets.UTF_8));
                    }
                } catch (IOException error) {
                    result.completeExceptionally(error);
                }
            }, "oracle client output");
            drain.setDaemon(true);
            drain.start();
            if (!client.waitFor(timeoutSeconds, TimeUnit.SECONDS)) {
                throw new AssertionError("Client timed out " + argv);
            }
            String out = result.get(5, TimeUnit.SECONDS);
            if (client.exitValue() != 0) {
                throw new AssertionError("Client exit " + client.exitValue() + " " + argv + "\n" + out);
            }
            return out;
        }
    }

    interface Scenarios {
        void run(Channel channel) throws Exception;
    }

    static void checkBothDirections(String cp, String serverMain, Scenarios scenarios) throws Exception {
        int port = freePort();
        String address = "127.0.0.1:" + port;
        try (var oracle = server(cp, port);
             var bridge = launch("bridge dc-to-http2 -> " + address, "node", BRIDGE, "dc-to-http2", "--grpc", address)) {
            Process p = bridge.child;
            scenarios.run(new Channel(new StdioTransport(p.getOutputStream(), p.getInputStream())));
        }
        int other = freePort();
        try (var bridge = listener(serverMain, other)) {
            String out = runClient(List.of(JAVA, "-cp", cp, "dc.oracle.OracleClient",
                    Integer.toString(other), ROOT.resolve("fixtures/oracle_scenarios.txt").toString()), 120);
            if (!out.contains("ORACLE CLIENT: ALL OK")) throw new AssertionError("Oracle output\n" + out);
        }
    }

    @Override
    public void close() throws IOException {
        // Give the Node bridge a chance to stop its own target.
        if (!child.isAlive()) return;
        child.destroy();
        try {
            if (!child.waitFor(5, TimeUnit.SECONDS)) {
                child.destroyForcibly();
                if (!child.waitFor(5, TimeUnit.SECONDS)) throw new IOException("Oracle child did not stop");
            }
        } catch (InterruptedException e) {
            child.destroyForcibly();
            Thread.currentThread().interrupt();
            throw new IOException("Interrupted during oracle cleanup", e);
        }
    }
}
