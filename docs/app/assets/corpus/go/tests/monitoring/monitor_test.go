package monitoring

import (
	"bufio"
	"fmt"
	"io"
	"net/http"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestMonitor(t *testing.T) {
	for _, addr := range []string{":9090", "0.0.0.0:0", "localhost:90", "[::]:0"} {
		if l, err := Listen(Options{Address: addr}); err == nil {
			l.Close()
			t.Fatal(addr)
		}
	}
	l, err := Listen(Options{Dashboard: true, Metrics: true})
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	get := func(path string, code int, contains string) {
		t.Helper()
		r, err := http.Get("http://" + l.Address + path)
		if err != nil {
			t.Fatal(err)
		}
		defer r.Body.Close()
		b, err := io.ReadAll(r.Body)
		if err != nil || r.StatusCode != code || !strings.Contains(string(b), contains) {
			t.Fatalf("%s: %v %d", path, err, r.StatusCode)
		}
	}
	get("/", 200, "Server activity")
	get("/healthz", 200, "ok")
	get("/readyz", 200, "ok")
	l.SetReady(false)
	get("/readyz", 503, "not ready")
	get("/healthz", 200, "ok")
	for _, k := range []string{"Origin", "Host"} {
		req, _ := http.NewRequest("GET", "http://"+l.Address+"/api/stats", nil)
		if k == "Host" {
			req.Host = "evil.example"
		} else {
			req.Header.Set(k, "https://evil.example")
		}
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		res.Body.Close()
		if res.StatusCode != 403 {
			t.Fatal(k)
		}
	}
	finish := l.BeginRPC("/echo.Echo/Unary")
	get("/api/stats", 200, `"Active":1`)
	finish("CANCELLED", "", "")
	finish("OK", "", "")
	get("/metrics", 200, `grpc_dc_rpc_canceled_total{method="/echo.Echo/Unary"} 1`)
	res, err := http.Get("http://" + l.Address + "/api/events")
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	line, err := bufio.NewReader(res.Body).ReadString('\n')
	if err != nil || !strings.HasPrefix(line, "data: ") {
		t.Fatal(line)
	}
	if err = l.Close(); err != nil {
		t.Fatal(err)
	}
}
func TestBounded(t *testing.T) {
	m := New()
	var wg sync.WaitGroup
	for i := range 400 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			finish := m.BeginRPC(fmt.Sprintf("/svc/R%d", i))
			finish("OK", strings.Repeat("1", 32), strings.Repeat("2", 16))
		}()
	}
	wg.Wait()
	s := m.Snapshot()
	if s.Active != 0 || s.Calls != 400 || len(s.Methods) > 257 || len(s.Spans) != 32 {
		t.Fatal(s.Calls)
	}
}
func TestConsume(t *testing.T) {
	m := New()
	if err := m.Consume(strings.NewReader("peer +\nbytes 2 3\nnat 2 10 1 1\ntransport 1 0 3 1700 50\nbegin a /svc/Rpc\nbegin b /svc/Rpc\nend b OK\n")); err != nil {
		t.Fatal(err)
	}
	s := m.Snapshot()
	if s.Calls != 2 || s.Active != 0 || s.Errors != 1 || s.Ready || !s.NAT.Inconsistent || s.Transport.RTTMS != 1.7 || s.Sent != 2 || s.Received != 3 || s.Peers != 1 {
		t.Fatal(s)
	}
	for _, line := range []string{"begin a /a/b\nbegin a /a/b", "end c OK", "begin b /foo/secret?token=abc", "nat -1 2 3 0", strings.Repeat("x", 2000)} {
		if m.Consume(strings.NewReader(line)) == nil {
			t.Fatal("accepted invalid event")
		}
	}
}
func TestDisabledRoutes(t *testing.T) {
	l, err := Listen(Options{})
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	for _, path := range []string{"/", "/metrics"} {
		r, err := http.Get("http://" + l.Address + path)
		if err != nil {
			t.Fatal(err)
		}
		r.Body.Close()
		if r.StatusCode != 404 {
			t.Fatal(path)
		}
	}
	start := l.BeginRPC("/svc/Method")
	time.Sleep(time.Millisecond)
	start("DEADLINE_EXCEEDED", "", "")
	if s := l.Snapshot(); s.Deadlines != 1 || s.Methods[0].P99 < 1 {
		t.Fatal(s)
	}
}

func TestMissingTransportMeasurements(t *testing.T) {
	m := New()
	for _, line := range []string{"transport 1 0 - - 20", "transport 1 0 0 0 0", "transport clear"} {
		if err := m.Consume(strings.NewReader(line + "\n")); err != nil {
			t.Fatal(err)
		}
		var out strings.Builder
		metrics(&out, m.Snapshot())
		known := line == "transport 1 0 0 0 0"
		for _, key := range []string{"grpc_dc_rtt_seconds", "grpc_dc_retransmits_total"} {
			if strings.Contains(out.String(), key) != known {
				t.Fatalf("%s: %s", line, out.String())
			}
		}
		if strings.Contains(out.String(), "grpc_dc_loss_percent") != (line != "transport clear") {
			t.Fatal(line)
		}
	}
	for _, bad := range []string{"transport - 0 0 0 0", "transport 1 0 0 0 -", "transport clear 1"} {
		if err := m.Consume(strings.NewReader(bad + "\n")); err == nil {
			t.Fatal(bad)
		}
	}
}

func TestRelay(t *testing.T) {
	m := New()
	for _, line := range []string{"relay 3 2 100 1000 0 42 serving", "relay 1 2 3 4 5 6 sensitive", "relay 1 2 -1 4 5 6 timeout"} {
		if m.Consume(strings.NewReader(line)) == nil {
			t.Fatal(line)
		}
	}
	if err := m.Consume(strings.NewReader("relay 2 8 123 1000 3 0 serving")); err != nil {
		t.Fatal(err)
	}
	s := m.Snapshot()
	var out strings.Builder
	metrics(&out, s)
	if !strings.Contains(out.String(), "grpc_dc_relay_denied_total 3") || s.Relay.Allocations != 2 {
		t.Fatal(out.String())
	}
	s.Relay.Allocations = 5
	if m.Snapshot().Relay.Allocations != 2 {
		t.Fatal("mutable snapshot")
	}
	if err := m.Consume(strings.NewReader("relay 0 0 0 0 0 1200 timeout")); err != nil {
		t.Fatal(err)
	}
	out.Reset()
	metrics(&out, m.Snapshot())
	if !strings.Contains(out.String(), "grpc_dc_relay_latency_seconds 0.0012") || strings.Contains(out.String(), "relay_allocations") {
		t.Fatal(out.String())
	}
}

func TestWaterfallKeepsBoundedTimingAndValidatedParents(t *testing.T) {
	m := New()
	root := m.BeginSpanRPC("/demo.Parent/Read")
	child := m.BeginSpanRPC("/demo.Child/Read")
	trace := strings.Repeat("a", 32)
	id := strings.Repeat("b", 16)
	child("OK", trace, strings.Repeat("c", 16), id)
	root("OK", trace, id, "private-data")
	root("INTERNAL", trace, id, "")
	spans := m.Snapshot().Spans
	if len(spans) != 2 || spans[0].ParentSpanID != id || spans[1].ParentSpanID != "" ||
		spans[0].StartMS < spans[1].StartMS || spans[1].DurationMS < spans[0].DurationMS {
		t.Fatal(spans)
	}
	if err := m.Consume(strings.NewReader("begin id /demo.C/Call\nend id OK " + trace + " dddddddddddddddd " + id + "\n")); err != nil {
		t.Fatal(err)
	}
	if m.Snapshot().Spans[2].ParentSpanID != id {
		t.Fatal("lost parent")
	}
}

func TestMeshStatus(t *testing.T) {
	m := New()
	if err := m.Consume(strings.NewReader("mesh online 3 1 0 2 1 0 1\n")); err != nil {
		t.Fatal(err)
	}
	s := m.Snapshot()
	var out strings.Builder
	metrics(&out, s)
	if s.Mesh.Peers != 3 || !strings.Contains(out.String(), "grpc_dc_mesh_recoveries_total 1") {
		t.Fatal(out.String())
	}
	s.Mesh.UDP = 0
	if m.Snapshot().Mesh.UDP != 1 {
		t.Fatal("mutable snapshot")
	}
	for _, line := range []string{"mesh 127.0.0.1 0 1 0 2 1 0 1", "mesh online 3 1 2 2 1 0 1", "mesh online 0"} {
		if m.Consume(strings.NewReader(line)) == nil {
			t.Fatal("accepted bad mesh event")
		}
	}
}
