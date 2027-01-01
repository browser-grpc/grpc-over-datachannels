package dcwebrtc

// Cross-implementation tests: Go stack against the JS stack
// (node harnesses) and the Rust stack (cargo examples). Each test
// skips when its external harness is unavailable, so `go test` on a
// bare Go toolchain stays green; Dockerfile.ci provides all of them.

import (
	"bufio"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
)

func repoPath(t *testing.T, rel string) string {
	t.Helper()
	abs, err := filepath.Abs(filepath.Join("..", "..", rel))
	if err != nil {
		t.Fatal(err)
	}
	return abs
}

func externalHarness(t *testing.T, path string) string {
	t.Helper()
	bin := repoPath(t, path)
	_, err := os.Stat(bin)
	if err == nil && strings.HasSuffix(bin, ".mjs") {
		_, err = exec.LookPath("node")
	}
	if err != nil {
		if os.Getenv("GRPC_DC_REQUIRE_ORACLE") != "" {
			t.Fatal(err)
		}
		t.Skip(err)
	}
	return bin
}

func startHarness(t *testing.T, cmd *exec.Cmd) {
	t.Helper()
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_ = cmd.Process.Kill()
		_ = cmd.Wait()
	})
}

// The harness binds UDP port zero and announces the actual endpoint.
// Start the handshake timer only after both binaries have been built.
func echoServer(t *testing.T, cmd *exec.Cmd) string {
	t.Helper()
	stderr, err := cmd.StderrPipe()
	if err != nil {
		t.Fatal(err)
	}
	startHarness(t, cmd)
	ready := make(chan string, 1)
	go func() {
		defer close(ready)
		scan := bufio.NewScanner(stderr)
		for scan.Scan() {
			line := scan.Text()
			fmt.Fprintln(os.Stderr, line)
			if port, ok := strings.CutPrefix(line, "LISTENING "); ok {
				ready <- port
			}
		}
	}()
	select {
	case port := <-ready:
		if n, err := strconv.ParseUint(port, 10, 16); err != nil || n == 0 {
			t.Fatalf("UDP harness did not announce a bound port: %q", port)
		}
		return port
	case <-time.After(30 * time.Second):
		t.Fatal("UDP harness did not become ready")
		return ""
	}
}

// runEchoClient drives an echo-client harness: writes line, expects reply.
func runEchoClient(t *testing.T, cmd *exec.Cmd, line string) string {
	t.Helper()
	stdin, err := cmd.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	cmd.Stderr = os.Stderr
	startHarness(t, cmd)
	go func() {
		fmt.Fprintln(stdin, line)
	}()
	reader := bufio.NewReader(stdout)
	type readResult struct {
		line string
		err  error
	}
	resultCh := make(chan readResult, 1)
	go func() {
		text, err := reader.ReadString('\n')
		resultCh <- readResult{strings.TrimRight(text, "\n"), err}
	}()
	select {
	case result := <-resultCh:
		if result.err != nil && result.line == "" {
			t.Fatalf("client harness: %v", result.err)
		}
		return result.line
	case <-time.After(60 * time.Second):
		t.Fatal("echo client timed out")
		return ""
	}
}

func buildGoHarness(t *testing.T, name string) string {
	t.Helper()
	out := filepath.Join(t.TempDir(), name)
	cmd := exec.Command("go", "build", "-o", out, "./cmd/"+name)
	cmd.Dir = "."
	if output, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("go build %s: %v (%s)", name, err, output)
	}
	return out
}

func TestCrossJsDcEchoGoClient(t *testing.T) {
	harness := externalHarness(t, "webrtc/js/examples/dc_echo.mjs")
	client := buildGoHarness(t, "dc_echo")
	port := echoServer(t, exec.Command("node", harness, "server", "0"))
	reply := runEchoClient(t, exec.Command(client, "client", port), "go to js")
	if reply != "re:go to js" {
		t.Fatalf("reply = %q", reply)
	}
}

func TestCrossJsDcEchoGoServer(t *testing.T) {
	harness := externalHarness(t, "webrtc/js/examples/dc_echo.mjs")
	server := buildGoHarness(t, "dc_echo")
	port := echoServer(t, exec.Command(server, "server", "0"))
	reply := runEchoClient(t, exec.Command("node", harness, "client", port), "js to go")
	if reply != "re:js to go" {
		t.Fatalf("reply = %q", reply)
	}
}

func peerFiles(t *testing.T) (string, string) {
	dir := t.TempDir()
	return filepath.Join(dir, "offer.sdp"), filepath.Join(dir, "answer.sdp")
}

func crossPeer(t *testing.T, goOffers bool, line string, other ...string) {
	t.Helper()
	goBin := buildGoHarness(t, "peer_echo")
	offer, answer := peerFiles(t)
	offerer, answerer := []string{goBin}, other
	if !goOffers {
		offerer, answerer = answerer, offerer
	}
	peer := func(argv []string, role string) *exec.Cmd {
		return exec.Command(argv[0], append(argv[1:], role, offer, answer)...)
	}
	server := peer(answerer, "answerer")
	server.Stderr = os.Stderr
	startHarness(t, server)
	if reply := runEchoClient(t, peer(offerer, "offerer"), line); reply != "re:"+line {
		t.Fatalf("reply = %q", reply)
	}
}

func TestCrossJsPeerGoOfferer(t *testing.T) {
	crossPeer(t, true, "go peer to js peer", "node", externalHarness(t, "webrtc/js/examples/peer_echo.mjs"))
}

func TestCrossJsPeerGoAnswerer(t *testing.T) {
	crossPeer(t, false, "js peer to go peer", "node", externalHarness(t, "webrtc/js/examples/peer_echo.mjs"))
}

func TestCrossRustPeerGoOfferer(t *testing.T) {
	crossPeer(t, true, "go peer to rust peer", externalHarness(t, "webrtc/rust/target/debug/examples/peer_echo"))
}
