package echo

// Direct coverage for the example service
// implementations: the parent package's e2e suites use
// their own impls, so EchoService/DynamicEchoService in
// this package previously measured 0%.

import (
	"context"
	"io"
	"testing"

	grpcdc "github.com/browser-grpc/grpc-over-datachannels/go"
)

func setupEchoClient(t *testing.T) (*EchoClient, func()) {
	t.Helper()
	a, b := grpcdc.MemoryTransportPair()
	server := grpcdc.NewServer()
	RegisterEchoServer(server, EchoService{})
	server.ServeTransport(b)
	return NewEchoClient(grpcdc.NewChannel(a)), func() {}
}

func TestCoverageEchoServiceImpl(t *testing.T) {
	client, done := setupEchoClient(t)
	defer done()
	ctx := context.Background()

	resp, err := client.Unary(ctx, &EchoRequest{Message: "hello"})
	if err != nil || resp.Message != "echo: hello" {
		t.Fatalf("unary = %v, %v", resp, err)
	}
	if _, err := client.Unary(ctx, &EchoRequest{Message: "fail"}); err == nil {
		t.Fatal("expected fail status")
	}

	ss, err := client.ServerStream(ctx, &EchoRequest{Message: "tick", Count: 2})
	if err != nil {
		t.Fatal(err)
	}
	n := 0
	for {
		_, err := ss.Recv()
		if err == io.EOF {
			break
		}
		if err != nil {
			t.Fatal(err)
		}
		n++
	}
	if n != 2 {
		t.Fatalf("server-stream got %d, want 2", n)
	}

	joined, err := client.ClientStream(ctx,
		&EchoRequest{Message: "a"}, &EchoRequest{Message: "b"})
	if err != nil || joined.Message != "a+b" {
		t.Fatalf("client-stream = %v, %v", joined, err)
	}

	bidi, err := client.Bidi(ctx, &EchoRequest{Message: "x"})
	if err != nil {
		t.Fatal(err)
	}
	echo, err := bidi.Recv()
	if err != nil || echo.Message != "x" {
		t.Fatalf("bidi = %v, %v", echo, err)
	}
}

func getStr(m *grpcdc.GenericMessage, field uint32, want string) bool {
	v, ok := m.Get(field)
	return ok && v == want
}

func TestCoverageDynamicEchoService(t *testing.T) {
	svc := DynamicEchoService{}
	method := &grpcdc.MethodModel{
		Name: "Unary",
		Input: &grpcdc.MessageModel{FullName: "echo.EchoRequest", Fields: map[uint32]*grpcdc.FieldModel{
			1: {Number: 1, Name: "message", Type: grpcdc.FieldTypeString},
			2: {Number: 2, Name: "count", Type: grpcdc.FieldTypeInt32},
		}},
		Output: &grpcdc.MessageModel{FullName: "echo.EchoResponse", Fields: map[uint32]*grpcdc.FieldModel{
			1: {Number: 1, Name: "message", Type: grpcdc.FieldTypeString},
			2: {Number: 2, Name: "index", Type: grpcdc.FieldTypeInt32},
		}},
	}
	req := grpcdc.NewGenericMessage(method.Input)
	req.Set(1, "hello")
	req.Set(2, int64(2))
	ctx := context.Background()

	resp, err := svc.Unary(ctx, method, req)
	if err != nil || !getStr(resp, 1, "echo: hello") {
		t.Fatalf("dynamic unary = %v, %v", resp, err)
	}

	var sent []*grpcdc.GenericMessage
	if err := svc.ServerStream(ctx, method, req, func(m *grpcdc.GenericMessage) error {
		sent = append(sent, m)
		return nil
	}); err != nil || len(sent) != 2 {
		t.Fatalf("dynamic server-stream sent=%d err=%v", len(sent), err)
	}

	calls := 0
	joined, err := svc.ClientStream(ctx, method, func() (*grpcdc.GenericMessage, error) {
		calls++
		if calls > 1 {
			return nil, io.EOF
		}
		m := grpcdc.NewGenericMessage(method.Input)
		m.Set(1, "one")
		return m, nil
	})
	if err != nil || !getStr(joined, 1, "one") {
		t.Fatalf("dynamic client-stream = %v, %v", joined, err)
	}

	bidiCalls := 0
	var bidiSent []*grpcdc.GenericMessage
	err = svc.Bidi(ctx, method, func() (*grpcdc.GenericMessage, error) {
		bidiCalls++
		if bidiCalls > 1 {
			return nil, io.EOF
		}
		m := grpcdc.NewGenericMessage(method.Input)
		m.Set(1, "ping")
		return m, nil
	}, func(m *grpcdc.GenericMessage) error {
		bidiSent = append(bidiSent, m)
		return nil
	})
	if err != nil || len(bidiSent) != 1 || !getStr(bidiSent[0], 1, "ping") {
		t.Fatalf("dynamic bidi sent=%v err=%v", bidiSent, err)
	}
}

func TestCoverageStdioTransport(t *testing.T) {
	r, w := io.Pipe()
	tr := NewStdioTransport(w, r)
	payload := []byte("hello-stdio")
	go func() {
		_ = tr.Send(payload)
	}()
	got, err := tr.Recv()
	if err != nil || string(got) != string(payload) {
		t.Fatalf("stdio roundtrip = %q, %v", got, err)
	}
	_ = w.Close()
	if _, err := tr.Recv(); err == nil {
		t.Fatal("expected EOF after close")
	}
}

func TestCoverageOtlpFlush(t *testing.T) {
	// Flush with no endpoint configured must not panic.
	tr := NewOtlpTracer("coverage", "")
	tr.Flush()
}

func TestCoverageStructdcTranscode(t *testing.T) {
	req := (&EchoRequest{Message: "abc", Count: 2}).MarshalDC()
	structBytes, err := EchoPbStructdcTranscode(true, "echo.EchoRequest", req)
	if err != nil {
		t.Skipf("structdc unavailable: %v", err)
	}
	back, err := EchoPbStructdcTranscode(false, "echo.EchoRequest", structBytes)
	if err != nil {
		t.Fatal(err)
	}
	var round EchoRequest
	if err := round.UnmarshalDC(back); err != nil {
		t.Fatal(err)
	}
	if round.Message != "abc" || round.Count != 2 {
		t.Fatalf("roundtrip = %+v", round)
	}
}
