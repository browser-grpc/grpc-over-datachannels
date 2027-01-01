package main

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"sync/atomic"
	"testing"
	"time"

	"connectrpc.com/connect/v2/connecthttp"
	dc "github.com/browser-grpc/grpc-over-datachannels/go"
	echo "github.com/browser-grpc/grpc-over-datachannels/go/examples"
)

func TestRoundTrip(t *testing.T) {
	testRoundTrip(t, nil, nil)
}
func testRoundTrip(t *testing.T, dcCodec, httpCodec dc.DCS1Schema) {
	raw, err := os.ReadFile(bindingPath())
	if err != nil {
		t.Fatal(err)
	}
	specs, err := routes(raw)
	if err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"h2", "websocket"} {
		t.Run(name, func(t *testing.T) {
			opts := codecOptions(httpCodec, name == "websocket", []string{"x-echo", "traceparent", schemaHeader}, nil)
			pair := func() (dc.Transport, dc.Transport) {
				a, b := dc.MemoryTransportPair()
				a, err := wrapCodec(dcCodec, a)
				if err != nil {
					t.Fatal(err)
				}
				b, err = wrapCodec(dcCodec, b)
				if err != nil {
					t.Fatal(err)
				}
				return a, b
			}
			a, b := pair()
			srv := dc.NewServer()
			echo.RegisterEchoServer(srv, echo.EchoService{})
			defer srv.ServeTransport(b).Close()
			upstream := dc.NewChannel(a)
			defer upstream.Endpoint().Close()
			var upgrades, h2 atomic.Int32
			edge := listenerWithCodec(specs, upstream, nil, httpCodec, opts...)
			httpSrv := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Header.Get("Upgrade") == "websocket" {
					upgrades.Add(1)
					if httpCodec != nil && r.Header.Get("Sec-Websocket-Protocol") != "connectrpc.1+dcs1" {
						t.Error("missing DCS1 subprotocol")
					}
				} else if httpCodec != nil {
					expected := "application/connect+dcs1"
					if r.URL.Path == "/echo.Echo/Unary" {
						expected = "application/dcs1"
					}
					if r.Header.Get("Content-Type") != expected || len(r.Header.Get(schemaHeader)) != 64 {
						t.Error("wrong DCS1 headers", r.URL.Path, r.Header.Get("Content-Type"))
					}
				}
				if r.ProtoMajor == 2 {
					h2.Add(1)
				}
				edge.ServeHTTP(w, r)
			}))
			httpSrv.EnableHTTP2 = name == "h2"
			httpSrv.StartTLS()
			defer httpSrv.Close()
			clientEdge := forwardWithCodec(specs, connecthttp.NewTransport(httpSrv.Client(), httpSrv.URL, opts...), httpCodec)
			c, d := pair()
			defer clientEdge.ServeTransport(c).Close()
			ch := dc.NewChannel(d)
			defer ch.Endpoint().Close()
			ctx, cancel := context.WithTimeout(t.Context(), 6*time.Second)
			defer cancel()
			client := echo.NewEchoClient(ch)
			req := func(s string) *echo.EchoRequest { return &echo.EchoRequest{Message: s} }
			var out echo.EchoResponse
			err := ch.UnaryWithMetadata(ctx, "/echo.Echo/Unary", req("hello"), &out, map[string]string{"x-echo": "meta"})
			if err != nil || out.Message != "echo: hello [meta]" {
				t.Fatalf("unary: %+v %v", out, err)
			}
			stream, err := client.ServerStream(ctx, &echo.EchoRequest{Message: "tick", Count: 3})
			if err != nil {
				t.Fatal(err)
			}
			for i := range 3 {
				item, e := stream.Recv()
				if e != nil || item.Index != int32(i) {
					t.Fatalf("tick: %v %v", item, e)
				}
			}
			if _, e := stream.Recv(); e != io.EOF {
				t.Fatalf("end: %v", e)
			}
			joined, err := client.ClientStream(ctx, req("a"), req("b"))
			if err != nil || joined.Message != "a+b" {
				t.Fatalf("client stream: %v %v", joined, err)
			}
			bidi, err := ch.OpenStream(ctx, "/echo.Echo/Bidi", nil)
			if err != nil {
				t.Fatal(err)
			}
			for _, s := range []string{"one", "two"} {
				if e := bidi.Send(req(s)); e != nil {
					t.Fatal(e)
				}
				var item echo.EchoResponse
				if e := bidi.Recv(&item); e != nil || item.Message != s {
					t.Fatalf("bidi: %+v %v", item, e)
				}
			}
			if e := bidi.CloseSend(); e != nil {
				t.Fatal(e)
			}
			if e := bidi.Send(req("late")); e != io.ErrClosedPipe {
				t.Fatal(e)
			}
			if e := bidi.Recv(&out); e != io.EOF {
				t.Fatalf("end: %v", e)
			}
			if _, e := client.Unary(ctx, req("fail")); e == nil || dc.Status(e).Code != dc.CodeInvalidArgument {
				t.Fatalf("status: %v", e)
			}
			if name == "h2" && (h2.Load() < 5 || upgrades.Load() != 0) {
				t.Fatalf("wrong HTTP/2 or upgrade count %d/%d", h2.Load(), upgrades.Load())
			}
			if name == "websocket" && upgrades.Load() != 2 {
				t.Fatalf("expected two WebSocket calls, saw %d", upgrades.Load())
			}
			slow, stop := context.WithTimeout(ctx, 40*time.Millisecond)
			defer stop()
			if _, e := client.Unary(slow, &echo.EchoRequest{DelayMs: 300}); e == nil || dc.Status(e).Code != dc.CodeDeadlineExceeded {
				t.Fatalf("deadline: %v", e)
			}
			if _, e := client.Unary(ctx, req("reused")); e != nil {
				t.Fatal(e)
			}
		})
	}
}

func bindingPath() string {
	if f := os.Getenv("CONNECT_BINDING"); f != "" {
		return f
	}
	return "testdata/echo.connect.json"
}

func TestOptInPolicy(t *testing.T) {
	secret := []byte("test-only-signing-key-0123456789")
	verify := verifyBearer(&dc.RendezvousAuth{Secret: secret, Issuer: "test", Audience: "edge"})
	token := dc.IssueRendezvousToken(secret, &dc.RendezvousClaims{Sub: "alice", Iss: "test", Aud: "edge", Exp: time.Now().Unix() + 60})
	for _, auth := range []string{"", "Bearer invalid", "Bearer " + token} {
		_, e := verify(t.Context(), dc.CallInfo{Metadata: map[string]string{"authorization": auth}})
		if (e == nil) != (auth == "Bearer "+token) {
			t.Fatalf("auth: %v", e)
		}
	}
	h := browserAccess(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { t.Fatal("unexpected call") }), "https", "https://tools.example", nil)
	for origin, code := range map[string]int{"https://tools.example": 204, "https://tools.example.attacker.test": 403, "null": 403} {
		r := httptest.NewRequest("OPTIONS", "https://rpc.example/", nil)
		r.Header.Set("Origin", origin)
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		if w.Code != code {
			t.Fatalf("%s got %d", origin, w.Code)
		}
	}
}

func TestBindingRestrictions(t *testing.T) {
	for _, data := range []string{
		`{"version":1,"transport":"connect","methods":[]}`,
		`{"version":1,"transport":"connect","methods":[{"path":"/../other","kind":"unary"}]}`,
		`{"version":1,"transport":"connect","methods":[{"path":"/test.Service/Echo","kind":"unknown"}]}`,
		`{"version":1,"transport":"connect","methods":[{"path":"/test.Service/Echo","kind":"bidi"},{"path":"/test.Service/Echo","kind":"bidi"}]}`,
	} {
		if _, err := routes([]byte(data)); err == nil {
			t.Fatal("accepted invalid binding")
		}
	}
}

func TestOnlineSession(t *testing.T) {
	var revoked atomic.Bool
	issuer := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/auth/inspect" || r.Method != "POST" || r.Header.Get("Authorization") != "Bearer test" || revoked.Load() {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		io.WriteString(w, `{"iss":"https://`+r.Host+`","aud":"example.Vault","sub":"anonymous"}`)
	}))
	defer issuer.Close()
	check, err := passkeyPolicy(issuer.URL, "example.Vault", *issuer.Client())
	if err != nil {
		t.Fatal(err)
	}
	info := dc.CallInfo{Metadata: map[string]string{"authorization": "Bearer test"}}
	if _, e := check(t.Context(), info); e != nil {
		t.Fatal(e)
	}
	revoked.Store(true)
	if _, e := check(t.Context(), info); e == nil || e.Code != dc.CodeUnauthenticated {
		t.Fatal(e)
	}
	if _, err := passkeyPolicy("http://external.example", "example.Vault", http.Client{}); err == nil {
		t.Fatal("accepted insecure issuer")
	}
}
