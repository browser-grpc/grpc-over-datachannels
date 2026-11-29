//go:build dc_connect

package connectmux

import (
	"encoding/json"
	"testing"
)

// Client and server muxes over the Rust dc-connect core,
// exchanging frames in-process: the wire parity contract
// every generated shim must satisfy (same conversation
// as crates/dc-connect's mux tests).
func TestMuxConversationParity(t *testing.T) {
	client := NewMux(true)
	defer client.Close()
	server := NewMux(false)
	defer server.Close()

	id, frame, err := client.OpenStream("/eliza.v1.ElizaService/Chat", "streaming", nil)
	if err != nil {
		t.Fatal(err)
	}
	if id != 1 {
		t.Fatalf("client stream id = %d, want 1", id)
	}
	ev, err := server.OnMessage(frame)
	if err != nil {
		t.Fatal(err)
	}
	if ev.Kind != EventHeaders || ev.Stream != 1 {
		t.Fatalf("server event = %+v", ev)
	}
	var headers struct {
		Path string `json:":path"`
		Kind []string `json:"connect-kind"`
	}
	if err := json.Unmarshal(ev.Payload, &headers); err != nil {
		t.Fatal(err)
	}
	if headers.Path != "/eliza.v1.ElizaService/Chat" || len(headers.Kind) != 1 || headers.Kind[0] != "streaming" {
		t.Fatalf("headers = %+v", headers)
	}

	data, err := client.Data(id, []byte("hello"))
	if err != nil {
		t.Fatal(err)
	}
	ev, err = server.OnMessage(data)
	if err != nil {
		t.Fatal(err)
	}
	if ev.Kind != EventData || string(ev.Payload) != "hello" {
		t.Fatalf("data event = %+v", ev)
	}

	hc, err := client.HalfClose(id)
	if err != nil {
		t.Fatal(err)
	}
	ev, err = server.OnMessage(hc)
	if err != nil {
		t.Fatal(err)
	}
	if ev.Kind != EventEnd {
		t.Fatalf("half-close event = %+v", ev)
	}

	reply, err := server.Data(id, []byte("reply"))
	if err != nil {
		t.Fatal(err)
	}
	ev, err = client.OnMessage(reply)
	if err != nil {
		t.Fatal(err)
	}
	if ev.Kind != EventData || string(ev.Payload) != "reply" {
		t.Fatalf("reply event = %+v", ev)
	}

	end, err := server.End(id, `{}`)
	if err != nil {
		t.Fatal(err)
	}
	ev, err = client.OnMessage(end)
	if err != nil {
		t.Fatal(err)
	}
	if ev.Kind != EventEnd {
		t.Fatalf("end event = %+v", ev)
	}
}

func TestCodeHelpers(t *testing.T) {
	if got := CodeString(3); got != "invalid_argument" {
		t.Fatalf("CodeString(3) = %q", got)
	}
	if got := CodeFromString("unavailable"); got != 14 {
		t.Fatalf("CodeFromString(unavailable) = %d", got)
	}
	if got := CodeHTTPStatus(5); got != 404 {
		t.Fatalf("CodeHTTPStatus(5) = %d", got)
	}
}
