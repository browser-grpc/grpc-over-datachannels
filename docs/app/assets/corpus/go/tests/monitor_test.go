package grpcdc_test

import (
	"context"
	grpcdc "github.com/browser-grpc/grpc-over-datachannels/go"
	echo "github.com/browser-grpc/grpc-over-datachannels/go/examples"
	"testing"
)

func TestMonitoring(t *testing.T) {
	server := grpcdc.NewServer()
	l, err := server.EnableMonitoring(grpcdc.MonitoringOptions{Metrics: true})
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	echo.RegisterEchoServer(server, echo.EchoService{})
	a, b := grpcdc.MemoryTransportPair()
	defer server.ServeTransport(b).Close()
	client := echo.NewEchoClient(grpcdc.NewChannel(a))
	call := func() {
		if _, err := client.Unary(context.Background(), &echo.EchoRequest{Message: "hello"}); err != nil {
			t.Fatal(err)
		}
	}
	call()
	s := l.Snapshot()
	if s.Calls != 1 || s.Active != 0 || s.Peers != 1 || s.Received == 0 || s.Sent == 0 || len(s.Spans) != 0 {
		t.Fatal(s)
	}
	grpcdc.SetTracer(&traceRecorder{})
	defer grpcdc.SetTracer(nil)
	call()
	s = l.Snapshot()
	if s.Calls != 2 || len(s.Spans) != 1 {
		t.Fatal(s)
	}
}
