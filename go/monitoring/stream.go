package monitoring

import (
	"bufio"
	"fmt"
	"io"
	"math"
	"strconv"
	"strings"
)

// A link event replaces all legs together. Missing legs never inherit a
// previous connection's counters. The schema bounds both names and sizes.
func parseLink(event []string) (map[string]map[string]uint64, bool) {
	if len(event) != len(linkFields)+2 || event[1] != "1" {
		return nil, false
	}
	sample := make(map[string]map[string]uint64)
	for i, leg := range linkFields {
		group := event[2+i]
		if group == "-" {
			continue
		}
		values := strings.Split(group, ",")
		if len(values) != leg.base && len(values) != len(leg.fields) {
			return nil, false
		}
		fields := make(map[string]uint64, len(values))
		for j, value := range values {
			n, err := strconv.ParseUint(value, 10, 64)
			if err != nil {
				return nil, false
			}
			fields[leg.fields[j]] = n
		}
		if leg.name == "tcp" && fields["rtt_samples"] == 0 {
			delete(fields, "handshake_rtt_ms")
		}
		sample[leg.name] = fields
	}
	if len(sample) == 0 {
		return nil, true
	}
	return sample, true
}

// Consume reads a dedicated, line-oriented event stream. IDs need only be
// unique among in-flight calls. No raw line is included in errors or metrics.
func (m *Monitor) Consume(in io.Reader) error {
	pending := map[string]func(string, string, string, string){}
	defer func() {
		for _, finish := range pending {
			finish("UNAVAILABLE", "", "", "")
		}
		m.SetReady(false)
	}()
	scanner := bufio.NewScanner(in)
	scanner.Buffer(make([]byte, 1024), 1024)
	for line := 1; scanner.Scan(); line++ {
		f := strings.Fields(scanner.Text())
		if len(f) == 0 {
			continue
		}
		bad := fmt.Errorf("invalid monitor event on line %d", line)
		switch f[0] {
		case "link":
			sample, ok := parseLink(f)
			if !ok {
				return bad
			}
			m.mu.Lock()
			m.stats.Link = sample
			m.mu.Unlock()
		case "begin":
			if len(f) != 3 || len(f[1]) > 64 || pending[f[1]] != nil || len(pending) >= 16384 || !methodPath.MatchString(f[2]) {
				return bad
			}
			pending[f[1]] = m.BeginSpanRPC(f[2])
		case "end":
			if (len(f) != 3 && len(f) != 5 && len(f) != 6) || pending[f[1]] == nil || !statusName.MatchString(f[2]) {
				return bad
			}
			for len(f) < 6 {
				f = append(f, "")
			}
			pending[f[1]](f[2], f[3], f[4], f[5])
			delete(pending, f[1])
		case "ready":
			if len(f) != 2 || (f[1] != "0" && f[1] != "1") {
				return bad
			}
			m.SetReady(f[1] == "1")
		case "ice":
			if len(f) != 2 || !m.SetICE(f[1]) {
				return bad
			}
		case "mesh":
			if len(f) != 9 {
				return bad
			}
			switch f[1] {
			case "discovering", "orphaned", "recovering", "online", "relayed":
			default:
				return bad
			}
			var v [7]uint64
			for i, s := range f[2:] {
				n, err := strconv.ParseUint(s, 10, 64)
				if err != nil || ((i == 1 || i == 2 || i == 5 || i == 6) && n > 1) {
					return bad
				}
				v[i] = n
			}
			m.mu.Lock()
			m.stats.Mesh = &Mesh{f[1], v[0], v[1], v[2], v[3], v[4], v[5], v[6]}
			m.mu.Unlock()
		case "relay":
			if len(f) != 8 {
				return bad
			}
			switch f[7] {
			case "serving", "listening", "recovering", "timeout", "failed", "forced", "direct":
			default:
				return bad
			}
			var v [6]uint64
			for i, s := range f[1:7] {
				x, err := strconv.ParseUint(s, 10, 64)
				if err != nil {
					return bad
				}
				v[i] = x
			}
			if v[0] > v[1] {
				return bad
			}
			m.mu.Lock()
			m.stats.Relay = &Relay{v[0], v[1], v[2], v[3], v[4], v[5], f[7]}
			m.mu.Unlock()
		case "peer":
			if len(f) != 2 || (f[1] != "+" && f[1] != "-") {
				return bad
			}
			if f[1] == "+" {
				m.Peer(1)
			} else {
				m.Peer(-1)
			}
		case "bytes", "nat", "transport":
			if len(f) == 2 && f[0] == "transport" && f[1] == "clear" {
				m.mu.Lock()
				m.stats.Transport = nil
				m.stats.RTTUnknown, m.stats.RetransmitsUnknown = false, false
				m.mu.Unlock()
				continue
			}
			count := map[string]int{"bytes": 2, "nat": 4, "transport": 5}[f[0]]
			if len(f) != count+1 {
				return bad
			}
			var v [5]uint64
			for i, s := range f[1:] {
				if f[0] == "transport" && (i == 2 || i == 3) && s == "-" {
					continue
				}
				x, err := strconv.ParseUint(s, 10, 64)
				if err != nil {
					return bad
				}
				v[i] = x
			}
			switch f[0] {
			case "bytes":
				if v[0] > math.MaxInt || v[1] > math.MaxInt {
					return bad
				}
				m.Bytes(int(v[0]), int(v[1]))
			case "nat":
				if v[3] > 1 {
					return bad
				}
				m.SetNAT(NAT{v[0], v[1], v[2], v[3] == 1})
			case "transport":
				if v[4] > 10000 {
					return bad
				}
				m.mu.Lock()
				m.stats.Transport = &Transport{v[0], v[1], v[2], float64(v[3]) / 1000, float64(v[4]) / 100}
				m.stats.RetransmitsUnknown, m.stats.RTTUnknown = f[3] == "-", f[4] == "-"
				m.mu.Unlock()
			}
		default:
			return bad
		}
	}
	return scanner.Err()
}
