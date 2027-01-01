package grpcdc_test

// IPC transports (Go): Echo over a Unix domain socket via
// DialUds (host/plugin seam), and the stream transport over
// an in-memory pipe pair.

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"io"
	"net"
	"os"
	"path/filepath"
	"sync"
	"testing"

	grpcdc "github.com/browser-grpc/grpc-over-datachannels/go"
	echo "github.com/browser-grpc/grpc-over-datachannels/go/examples"
)

func TestIpcUdsEcho(t *testing.T) {
	path := filepath.Join(t.TempDir(), "plugin.sock")
	// Deep CI worktrees can exceed sockaddr_un.sun_path. Binding a
	// shorter relative path still uses the same private test directory.
	if cwd, err := os.Getwd(); err == nil {
		if rel, err := filepath.Rel(cwd, path); err == nil && len(rel) < len(path) {
			path = rel
		}
	}
	ln, err := net.Listen("unix", path)
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	go func() {
		conn, err := ln.Accept()
		if err != nil {
			return
		}
		server := grpcdc.NewServer()
		echo.RegisterEchoServer(server, echo.EchoService{})
		server.ServeTransport(grpcdc.NewSidecarTransport(conn))
	}()

	transport, err := grpcdc.DialUds(path)
	if err != nil {
		t.Fatal(err)
	}
	defer transport.Close()
	client := echo.NewEchoClient(grpcdc.NewChannel(transport))
	resp, err := client.Unary(context.Background(), &echo.EchoRequest{Message: "hello-ipc"})
	if err != nil {
		t.Fatal(err)
	}
	if resp.Message != "echo: hello-ipc" {
		t.Fatalf("resp = %q", resp.Message)
	}
}

func TestIpcStreamTransportEcho(t *testing.T) {
	r1, w1 := io.Pipe()
	r2, w2 := io.Pipe()
	serverTransport := grpcdc.NewStreamTransport(r1, w2)
	clientTransport := grpcdc.NewStreamTransport(r2, w1)
	go func() {
		server := grpcdc.NewServer()
		echo.RegisterEchoServer(server, echo.EchoService{})
		server.ServeTransport(serverTransport)
	}()
	client := echo.NewEchoClient(grpcdc.NewChannel(clientTransport))
	resp, err := client.Unary(context.Background(), &echo.EchoRequest{Message: "hello-stdio"})
	if err != nil {
		t.Fatal(err)
	}
	if resp.Message != "echo: hello-stdio" {
		t.Fatalf("resp = %q", resp.Message)
	}
}

type shortIPCWriter struct{ calls int }

func (w *shortIPCWriter) Write(p []byte) (int, error) {
	w.calls++
	return len(p) - 1, nil
}

func TestStreamTransportFrameErrors(t *testing.T) {
	var wire bytes.Buffer
	binary.Write(&wire, binary.BigEndian, uint32(grpcdc.MaxDataPayload+grpcdc.HeaderLen+1))
	wire.Write([]byte{0, 0, 0, 0})
	w := &shortIPCWriter{}
	transport := grpcdc.NewStreamTransport(&wire, w)
	for i := 0; i < 2; i++ {
		_, err := transport.Recv()
		var status *grpcdc.StatusError
		if !errors.As(err, &status) || status.Code != grpcdc.CodeResourceExhausted {
			t.Fatalf("oversized frame: %v", err)
		}
		if err := transport.Send([]byte("test")); !errors.Is(err, io.ErrShortWrite) {
			t.Fatalf("short write: %v", err)
		}
	}
	if w.calls != 1 || wire.Len() != 4 {
		t.Fatal("attempted to resume after loss of framing")
	}
}

func TestStreamTransportSerializesMessages(t *testing.T) {
	var wire bytes.Buffer
	transport := grpcdc.NewStreamTransport(&wire, &wire)
	var wg sync.WaitGroup
	const count = 64
	for i := 0; i < count; i++ {
		wg.Add(1)
		go func(id byte) {
			defer wg.Done()
			if err := transport.Send(bytes.Repeat([]byte{id}, int(id)+1)); err != nil {
				t.Error(err)
			}
		}(byte(i))
	}
	wg.Wait()
	seen := map[byte]bool{}
	for i := 0; i < count; i++ {
		packet, err := transport.Recv()
		if err != nil || len(packet) < 1 {
			t.Fatalf("recv: %v, %v", packet, err)
		}
		id := packet[0]
		if seen[id] || id >= count || !bytes.Equal(packet, bytes.Repeat([]byte{id}, int(id)+1)) {
			t.Fatalf("unexpected IPC packet %x", packet)
		}
		seen[id] = true
	}
}
