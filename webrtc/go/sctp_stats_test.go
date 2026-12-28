package dcwebrtc

import "testing"

// AssociationStats: loss-injected counters must move exactly
// where the events happen (mirrors the Rust/JS stats tests).

func TestSctpStatsCountRetransmitsAndDuplicates(t *testing.T) {
	client := newSctpAssoc(true)
	server := newSctpAssoc(false)
	var now int64

	var deliverToServer func(packets [][]byte) []SctpEvent
	deliverToServer = func(packets [][]byte) []SctpEvent {
		var events []SctpEvent
		for _, p := range packets {
			replies, ev := server.HandlePacket(p, now)
			events = append(events, ev...)
			for _, r := range replies {
				back, _ := client.HandlePacket(r, now)
				events = append(events, deliverToServer(back)...)
			}
		}
		return events
	}

	init := client.Connect(now)
	events := deliverToServer([][]byte{init})
	_ = events
	if !client.IsEstablished() || !server.IsEstablished() {
		t.Fatal("not established")
	}

	packets := client.SendData(0, 63, []byte("lost once"), SendOptions{}, now)
	if len(packets) == 0 {
		t.Fatal("no packets")
	}
	sent := client.Stats()
	if sent.ChunksSent < 1 || sent.PacketsSent < 1 {
		t.Fatalf("sent stats: %+v", sent)
	}
	// Drop the first transmission; RTO retransmit must count.
	now += 1500
	retransmitted, _ := client.Tick(now)
	if len(retransmitted) == 0 {
		t.Fatal("expected retransmission after RTO")
	}
	afterTick := client.Stats()
	if afterTick.Retransmits < 1 {
		t.Fatalf("retransmits: %+v", afterTick)
	}
	if afterTick.FastRetransmits != 0 {
		t.Fatalf("timeout path is not fast retransmit: %+v", afterTick)
	}
	ev := deliverToServer(retransmitted)
	dataEvents := 0
	for _, e := range ev {
		if e.Type == "data" {
			dataEvents++
		}
	}
	if dataEvents != 1 {
		t.Fatalf("data events = %d", dataEvents)
	}
	_ = deliverToServer(retransmitted) // duplicate delivery
	serverStats := server.Stats()
	if serverStats.ChunksReceived < 2 {
		t.Fatalf("chunks received: %+v", serverStats)
	}
	if serverStats.DupChunks < 1 {
		t.Fatalf("duplicate delivery must count: %+v", serverStats)
	}
	if serverStats.PacketsReceived < 1 {
		t.Fatalf("packets received: %+v", serverStats)
	}
}

func TestSctpPersistentGapFastRetransmitsOnce(t *testing.T) {
	client, server := newSctpAssoc(true), newSctpAssoc(false)
	packet := client.Connect(0)
	for _, to := range []sctpAssoc{server, client, server, client} {
		replies, _ := to.HandlePacket(packet, 0)
		if len(replies) != 0 {
			packet = replies[0]
		}
	}
	if !client.IsEstablished() || !server.IsEstablished() {
		t.Fatal("not established")
	}

	// Withhold the first packet and its fast retry until the timeout.
	for i := 0; i <= 7; i++ {
		packets := client.SendData(0, PpidBinary, []byte{byte(i)}, SendOptions{}, 0)
		if len(packets) != 1 {
			t.Fatalf("send %d produced %d packets", i, len(packets))
		}
		if i == 0 {
			continue
		}
		acks, _ := server.HandlePacket(packets[0], 0)
		if len(acks) != 1 {
			t.Fatalf("expected one SACK for packet %d, got %d", i, len(acks))
		}
		retries, _ := client.HandlePacket(acks[0], 0)
		want := 0
		if i == 3 {
			want = 1
		}
		if len(retries) != want {
			t.Fatalf("gap report %d produced %d retries, want %d", i, len(retries), want)
		}
	}
	retries, _ := client.Tick(5000)
	if s := client.Stats(); len(retries) != 1 || s.FastRetransmits != 1 || s.Retransmits != 2 {
		t.Fatalf("timeout packets %d, stats %+v", len(retries), s)
	}
}
