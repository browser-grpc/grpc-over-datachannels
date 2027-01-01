package monitoring

import (
	"strings"
	"testing"
)

func TestLinkSnapshots(t *testing.T) {
	m := New()
	read := func(line string) {
		t.Helper()
		if err := m.Consume(strings.NewReader(line + "\n")); err != nil {
			t.Fatal(err)
		}
	}
	read("link 1 1,2,3,4,5,6,7 8,9,10,11,12,13,14,15,16,17,18,19,20 1,2,3,4,5,6,7,8,9,10,11,12")
	first := m.Snapshot()
	if first.Link["sctp"]["retransmits"] != 5 || first.Link["tcp"]["rtt_samples"] != 17 ||
		first.Link["http2"]["pending_write_bytes"] != 12 {
		t.Fatal(first.Link)
	}
	// No keys or mutable references from a caller can enter the collector.
	first.Link["sctp"]["retransmits"] = 999
	first.Link["tcp"]["private-key"] = 999
	first.Link["custom"] = map[string]uint64{"private-name": 999}
	delete(first.Link, "http2")
	var out strings.Builder
	metrics(&out, first)
	metrics(&out, m.Snapshot())
	for _, want := range []string{"grpc_dc_link_sctp_retransmits 5\n",
		"grpc_dc_link_tcp_handshake_rtt_seconds 0.016\n", "grpc_dc_link_tcp_retransmits 12\n",
		"grpc_dc_link_http2_pending_write_bytes 12\n"} {
		if !strings.Contains(out.String(), want) {
			t.Errorf("missing %s", want)
		}
	}
	if strings.Contains(out.String(), "private") {
		t.Fatal(out.String())
	}
	read("link 1 - 0,0,0,0,0,0,0,0,0,0,0,0,0 2,1,0")
	got := m.Snapshot()
	if _, ok := got.Link["tcp"]["handshake_rtt_ms"]; ok {
		t.Fatal("invented RTT")
	}
	if got.Link["sctp"] != nil || len(got.Link["http2"]) != 3 {
		t.Fatal(got.Link)
	}
	read("link 1 - - -")
	if m.Snapshot().Link != nil {
		t.Fatal("link not cleared")
	}
	max := func(n int) string { return strings.TrimSuffix(strings.Repeat("18446744073709551615,", n), ",") }
	read("link 1 " + max(7) + " " + max(13) + " " + max(12))
	if m.Snapshot().Link["tcp"]["bytes_sent"] != ^uint64(0) {
		t.Fatal("truncated uint64")
	}
}

func TestInvalidLinkEvents(t *testing.T) {
	m := New()
	for _, line := range []string{"link", "link 2 - - -", "link 1 - -", "link 1 - - - unexpected", "link 1 1,2 - -",
		"link 1 - 0,0,0 -", "link 1 - - 1,2,3,4", "link 1 - - 1,,3", "link 1 - - 1,-2,3", "link 1 - - 1,secret,3",
		"link 1 - - 1,2,18446744073709551616", "link 1 1,2,3,4,5,6,7 - " + strings.Repeat("9", 1024)} {
		err := m.Consume(strings.NewReader(line))
		if err == nil || strings.Contains(err.Error(), "secret") || m.Snapshot().Link != nil {
			t.Fatalf("invalid event accepted or disclosed: %v", err)
		}
	}
}
