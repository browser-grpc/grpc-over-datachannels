// Package monitoring collects bounded per-server statistics without a trace exporter.
package monitoring

import (
	"encoding/hex"
	"maps"
	"math"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"
)

const maxMethods = 256
const history = 256

type Method struct {
	Name                                       string
	Active, Calls, Errors, Canceled, Deadlines uint64
	P50, P95, P99                              float64
}

type series struct {
	Method
	samples [history]float64
}

type Span struct {
	Method, Status, TraceID, SpanID, ParentSpanID string
	StartMS                                       float64
	DurationMS                                    float64
}

type Transport struct {
	Direct, Relayed, Retransmits uint64
	RTTMS, LossPercent           float64
}

type Relay struct {
	Allocations, Limit, BytesPerSecond, PerAllocationLimit, Denied, LatencyUS uint64
	State                                                                     string
}

type NAT struct {
	Mappings, Refreshes, Timeouts uint64
	Inconsistent                  bool
}

// Mesh reports counts only. Never retain addresses, invitations or keys.
type Mesh struct {
	State                                                  string
	Peers, UDP, TCP, Missed, Recoveries, Relay, Allocation uint64
}

type Snapshot struct {
	// Latest cumulative sample. Only measured legs and fields are present.
	Link                                                              map[string]map[string]uint64 `json:",omitempty"`
	Mesh                                                              *Mesh
	Relay                                                             *Relay
	RTTUnknown, RetransmitsUnknown                                    bool
	ICE                                                               string
	Ready                                                             bool
	UptimeMS                                                          int64
	Peers, Sent, Received, Active, Calls, Errors, Canceled, Deadlines uint64
	Methods                                                           []Method
	Spans                                                             []Span
	Transport                                                         *Transport
	NAT                                                               *NAT
}

type Monitor struct {
	mu      sync.Mutex
	since   time.Time
	stats   Snapshot
	methods map[string]*series
}

func New() *Monitor {
	return &Monitor{since: time.Now(), stats: Snapshot{Ready: true}, methods: make(map[string]*series)}
}

func (m *Monitor) SetReady(ready bool) { m.mu.Lock(); defer m.mu.Unlock(); m.stats.Ready = ready }
func (m *Monitor) SetTransport(t Transport) {
	if math.IsNaN(t.RTTMS) || math.IsInf(t.RTTMS, 0) || t.RTTMS < 0 || math.IsNaN(t.LossPercent) || t.LossPercent < 0 || t.LossPercent > 100 {
		return
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	m.stats.Transport = &t
	m.stats.RTTUnknown, m.stats.RetransmitsUnknown = false, false
}

// SetICE accepts only known connection states. Never export arbitrary labels.
func (m *Monitor) SetICE(state string) bool {
	switch state {
	case "new", "checking", "connected", "completed", "failed", "disconnected", "closed":
		m.mu.Lock()
		m.stats.ICE = state
		m.mu.Unlock()
		return true
	}
	return false
}
func (m *Monitor) SetNAT(n NAT) { m.mu.Lock(); defer m.mu.Unlock(); m.stats.NAT = &n }
func (m *Monitor) Peer(delta int) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if delta < 0 && uint64(-delta) > m.stats.Peers {
		m.stats.Peers = 0
		return
	}
	m.stats.Peers += uint64(delta)
}
func (m *Monitor) Bytes(sent, received int) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if sent > 0 {
		m.stats.Sent += uint64(sent)
	}
	if received > 0 {
		m.stats.Received += uint64(received)
	}
}

var methodPath = regexp.MustCompile(`^/[a-zA-Z0-9_.]+/[a-zA-Z0-9_]+$`)
var statusName = regexp.MustCompile(`^[A-Z0-9_-]{1,40}$`)

func validID(id string, size int) bool {
	if len(id) != size || strings.Trim(id, "0") == "" {
		return false
	}
	_, err := hex.DecodeString(id)
	return err == nil
}

// BeginRPC returns a completion callback. Only sampled spans have IDs.
// No request bodies, headers, error messages or network addresses are accepted.
func (m *Monitor) BeginRPC(path string) func(string, string, string) {
	finish := m.BeginSpanRPC(path)
	return func(status, trace, span string) { finish(status, trace, span, "") }
}

// BeginSpanRPC records a parent ID and start relative to this monitor's clock.
// Request data and client-supplied timestamps never enter the history.
func (m *Monitor) BeginSpanRPC(path string) func(string, string, string, string) {
	m.mu.Lock()
	if len(path) > 192 || !methodPath.MatchString(path) || (len(m.methods) >= maxMethods && m.methods[path] == nil) {
		path = "other"
	}
	s := m.methods[path]
	if s == nil {
		s = &series{Method: Method{Name: path}}
		m.methods[path] = s
	}
	s.Active++
	m.stats.Active++
	m.mu.Unlock()
	start := time.Now()
	var once sync.Once
	return func(status, trace, span, parent string) {
		once.Do(func() {
			ms := float64(time.Since(start)) / 1e6
			m.mu.Lock()
			defer m.mu.Unlock()
			s.Active--
			m.stats.Active--
			s.samples[s.Calls%history] = ms
			s.Calls++
			m.stats.Calls++
			if status != "OK" {
				s.Errors++
				m.stats.Errors++
			}
			switch status {
			case "CANCELED", "CANCELLED":
				s.Canceled++
				m.stats.Canceled++
			case "DEADLINE_EXCEEDED", "DEADLINE-EXCEEDED":
				s.Deadlines++
				m.stats.Deadlines++
			}
			if validID(trace, 32) && validID(span, 16) && statusName.MatchString(status) {
				if len(m.stats.Spans) == 32 {
					copy(m.stats.Spans, m.stats.Spans[1:])
					m.stats.Spans = m.stats.Spans[:31]
				}
				if !validID(parent, 16) || parent == span {
					parent = ""
				}
				m.stats.Spans = append(m.stats.Spans, Span{Method: path, Status: status, TraceID: trace, SpanID: span, ParentSpanID: parent, StartMS: float64(start.Sub(m.since)) / 1e6, DurationMS: ms})
			}
		})
	}
}

func (m *Monitor) Snapshot() Snapshot {
	m.mu.Lock()
	out := m.stats
	if m.stats.Link != nil {
		out.Link = make(map[string]map[string]uint64, len(m.stats.Link))
		for name, values := range m.stats.Link {
			out.Link[name] = maps.Clone(values)
		}
	}
	out.UptimeMS = time.Since(m.since).Milliseconds()
	out.Spans = append([]Span{}, m.stats.Spans...)
	if out.Transport != nil {
		t := *out.Transport
		out.Transport = &t
	}
	if out.Relay != nil {
		r := *out.Relay
		out.Relay = &r
	}
	if out.Mesh != nil {
		data := *out.Mesh
		out.Mesh = &data
	}
	if out.NAT != nil {
		n := *out.NAT
		out.NAT = &n
	}
	rows := make([]series, 0, len(m.methods))
	for _, s := range m.methods {
		rows = append(rows, *s)
	}
	m.mu.Unlock()
	out.Methods = make([]Method, 0, len(rows))
	for i := range rows {
		s := &rows[i]
		if n := int(min(s.Calls, history)); n > 0 {
			values := s.samples[:n]
			sort.Float64s(values)
			percentile := func(p int) float64 { return values[(n*p+99)/100-1] }
			s.P50, s.P95, s.P99 = percentile(50), percentile(95), percentile(99)
		}
		out.Methods = append(out.Methods, s.Method)
	}
	sort.Slice(out.Methods, func(i, j int) bool { return out.Methods[i].Name < out.Methods[j].Name })
	return out
}
