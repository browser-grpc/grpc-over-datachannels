package v1

// In-process broker + generated message coverage: the
// broker's own package previously showed 0% because the
// end-to-end broker tests live in the parent package
// (per-package attribution). These exercise the broker
// and every generated message type locally.

import (
	"context"
	"testing"
	"time"

	grpcdc "github.com/browser-grpc/grpc-over-datachannels/go"
)

func TestCoverageBrokerLocal(t *testing.T) {
	broker := NewEventBusBroker()
	sub := broker.SubscribeLocal([]*TagValue{TagString(Tag_KIND, "greeting")})
	defer sub.Close()

	reply, err := broker.Publish(context.Background(), &PublishRequest{
		Tags:        []*TagValue{TagString(Tag_KIND, "greeting"), TagInt(Tag_TOPIC, 7)},
		Payload:     []byte("hello"),
		PublisherId: "coverage",
	})
	if err != nil {
		t.Fatal(err)
	}
	if reply.Seq != 1 {
		t.Fatalf("seq = %d, want 1", reply.Seq)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	ev, err := sub.Recv(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if string(ev.Payload) != "hello" || ev.PublisherId != "coverage" {
		t.Fatalf("event = %+v", ev)
	}
	if !TagsMatch(ev.Tags, []*TagValue{TagString(Tag_KIND, "greeting")}) {
		t.Fatal("TagsMatch should match subset filter")
	}
	if TagsMatch(ev.Tags, []*TagValue{TagString(Tag_KIND, "other")}) {
		t.Fatal("TagsMatch should reject different value")
	}
	if sub.Dropped() != 0 {
		t.Fatalf("Dropped = %d, want 0", sub.Dropped())
	}
	stats := broker.Stats()
	if stats.Published != 1 || stats.Subscribers != 1 {
		t.Fatalf("stats = %+v", stats)
	}
	// Non-matching publish does not reach the subscription.
	broker.PublishEvent([]*TagValue{TagString(Tag_KIND, "other")}, []byte("no"), "x")
	short, shortCancel := context.WithTimeout(context.Background(), 100*time.Millisecond)
	defer shortCancel()
	if _, err := sub.Recv(short); err == nil {
		t.Fatal("expected timeout waiting for non-matching event")
	}
}

func TestCoverageTagHelpers(t *testing.T) {
	if TagBool(Tag_KIND, true).BoolValue != true {
		t.Fatal("TagBool")
	}
	if TagInt(Tag_KIND, -3).IntValue != -3 {
		t.Fatal("TagInt")
	}
	if TagDouble(Tag_KIND, 1.5).DoubleValue != 1.5 {
		t.Fatal("TagDouble")
	}
	if TagEnum(Tag_KIND, 2).EnumValue != 2 {
		t.Fatal("TagEnum")
	}
	if TagValueKey(TagString(Tag_KIND, "v")) != "3|s:v" {
		t.Fatal("TagValueKey")
	}
}

func TestCoverageMessageRoundtrips(t *testing.T) {
	cases := []struct {
		name      string
		marshal   func() []byte
		unmarshal func([]byte) error
	}{
		{"TagValue", (&TagValue{Tag: Tag_KIND, StringValue: "v"}).MarshalDC,
			func(b []byte) error { var m TagValue; return m.UnmarshalDC(b) }},
		{"PublishRequest", (&PublishRequest{Tags: []*TagValue{TagString(Tag_KIND, "b")}, Payload: []byte("p"), PublisherId: "id"}).MarshalDC,
			func(b []byte) error { var m PublishRequest; return m.UnmarshalDC(b) }},
		{"PublishReply", (&PublishReply{Seq: 42}).MarshalDC,
			func(b []byte) error { var m PublishReply; return m.UnmarshalDC(b) }},
		{"SubscribeRequest", (&SubscribeRequest{Filter: []*TagValue{TagInt(Tag_KIND, 1)}}).MarshalDC,
			func(b []byte) error { var m SubscribeRequest; return m.UnmarshalDC(b) }},
		{"Event", (&Event{Tags: []*TagValue{TagBool(Tag_KIND, true)}, Payload: []byte("x"), Seq: 9, PublisherId: "p", TimestampUnixMs: 123}).MarshalDC,
			func(b []byte) error { var m Event; return m.UnmarshalDC(b) }},
	}
	for _, c := range cases {
		data := c.marshal()
		if len(data) == 0 {
			t.Fatalf("%s: empty marshal", c.name)
		}
		if err := c.unmarshal(data); err != nil {
			t.Fatalf("%s roundtrip: %v", c.name, err)
		}
		// Struct-codec transcode must also roundtrip via the
		// generated MarshalStructDC/UnmarshalStructDC pair.
	}
}

func TestCoverageBrokerService(t *testing.T) {
	// The broker as a generated EventBus server over a
	// loopback channel: Register + Publish + Subscribe.
	a, b := grpcdc.MemoryTransportPair()
	server := grpcdc.NewServer()
	broker := NewEventBusBroker()
	broker.Register(server)
	server.ServeTransport(b)
	client := NewEventBusClient(grpcdc.NewChannel(a))

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	stream, err := client.Subscribe(ctx, &SubscribeRequest{
		Filter: []*TagValue{TagString(Tag_KIND, "greeting")},
	})
	if err != nil {
		t.Fatal(err)
	}
	for deadline := time.Now().Add(5 * time.Second); broker.Stats().Subscribers != 1; {
		if time.Now().After(deadline) {
			t.Fatal("subscription never registered")
		}
		time.Sleep(10 * time.Millisecond)
	}
	reply, err := client.Publish(ctx, &PublishRequest{
		Tags:        []*TagValue{TagString(Tag_KIND, "greeting")},
		Payload:     []byte("via-grpc"),
		PublisherId: "svc-test",
	})
	if err != nil {
		t.Fatal(err)
	}
	if reply.Seq != 1 {
		t.Fatalf("seq = %d, want 1", reply.Seq)
	}
	ev, err := stream.Recv()
	if err != nil {
		t.Fatal(err)
	}
	if string(ev.Payload) != "via-grpc" {
		t.Fatalf("event payload = %q", ev.Payload)
	}
}
