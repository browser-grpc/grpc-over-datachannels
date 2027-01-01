//go:build !cgo && !js

package echo

import (
	"context"
	"io"
	"strings"
	"testing"
	"time"

	grpcdc "github.com/browser-grpc/grpc-over-datachannels/go"
)

func TestNoCgoTransport(t *testing.T) {
	client, peer := grpcdc.MemoryTransportPair()
	server := grpcdc.NewServer()
	RegisterEchoServer(server, EchoService{})
	server.ServeTransport(peer)
	ch := grpcdc.NewChannel(client)
	defer client.(io.Closer).Close()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	reply, err := NewEchoClient(ch).Unary(ctx, &EchoRequest{Message: "go"})
	if err != nil || reply.Message != "echo: go" {
		t.Fatalf("protobuf loopback %v, %v", reply, err)
	}
	if err := reply.UnmarshalStructDC(nil); err == nil || !strings.Contains(err.Error(), "requires cgo") {
		t.Fatalf("expected unavailable native struct bridge, got %v", err)
	}
}
