package grpcdc_test

import (
	"context"
	"fmt"
	"os"
	"runtime"
	"strconv"
	"testing"
	"time"

	grpcdc "github.com/browser-grpc/grpc-over-datachannels/go"
	echo "github.com/browser-grpc/grpc-over-datachannels/go/examples"
)

type idleEcho struct {
	echo.EchoService
	exited chan struct{}
}

func (s idleEcho) ServerStream(_ *echo.EchoRequest, stream echo.EchoServerStreamServer) error {
	defer func() { s.exited <- struct{}{} }()
	if err := stream.Send(&echo.EchoResponse{Message: "ready"}); err != nil {
		return err
	}
	<-stream.Context().Done()
	return stream.Context().Err()
}

// Run in its own process so other suites' goroutines do not affect the budget.
func TestReconnectSoak(t *testing.T) {
	if os.Getenv("GRPC_DC_RECONNECT_ROUNDS") == "" {
		t.Skip("run make test-reliability")
	}
	rounds, err := strconv.Atoi(os.Getenv("GRPC_DC_RECONNECT_ROUNDS"))
	if err != nil || rounds < 1 {
		t.Fatal("GRPC_DC_RECONNECT_ROUNDS must be a positive integer")
	}
	srv := grpcdc.NewServer()
	exited := make(chan struct{}, 1)
	echo.RegisterEchoServer(srv, idleEcho{exited: exited})
	cycle := func(i int) {
		a, b := grpcdc.MemoryTransportPair()
		server := srv.ServeTransport(b)
		defer server.Close()
		channel := grpcdc.NewChannel(a)
		defer channel.Endpoint().Close()
		client := echo.NewEchoClient(channel)
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		for n := 0; n < 128; n++ {
			msg := fmt.Sprintf("%d/%d", i, n)
			resp, err := client.Unary(ctx, req(msg, 0))
			if err != nil || resp.Message != "echo: "+msg {
				t.Fatalf("%s: response %v, error %v", msg, resp, err)
			}
		}
		stream, err := client.ServerStream(ctx, req("idle", 0))
		if err != nil {
			t.Fatal(err)
		}
		if r, err := stream.Recv(); err != nil || r.Message != "ready" {
			t.Fatalf("stream did not start: %v", err)
		}
		want := grpcdc.CodeUnavailable
		if i%2 == 0 {
			cancel()
			want = grpcdc.CodeCancelled
		} else {
			server.Close()
		}
		if _, err := stream.Recv(); err == nil || grpcdc.Status(err).Code != want {
			t.Fatalf("cycle %d: got %v, want %v", i, err, want)
		}
		select {
		case <-exited:
		case <-time.After(2 * time.Second):
			t.Fatalf("cycle %d: orphaned handler", i)
		}
	}
	sample := func() (int, int64) {
		runtime.GC()
		var stats runtime.MemStats
		runtime.ReadMemStats(&stats)
		return runtime.NumGoroutine(), int64(stats.HeapAlloc)
	}
	for i := 0; i < 4; i++ {
		cycle(i)
	}
	g0, h0 := sample()
	for i := 0; i < rounds; i++ {
		cycle(i)
	}
	g, h := sample()
	for deadline := time.Now().Add(2 * time.Second); (g > g0+4 || h > h0+4<<20) && time.Now().Before(deadline); {
		time.Sleep(20 * time.Millisecond)
		g, h = sample()
	}
	t.Logf("%d channels, %d unary calls, goroutines %d -> %d, live heap %+d bytes", rounds, rounds*128, g0, g, h-h0)
	if g > g0+4 || h > h0+4<<20 {
		t.Fatal("resources did not settle after closing all endpoints")
	}
}
