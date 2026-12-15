package monitoring

import (
	"bufio"
	"fmt"
	"io"
	"math"
	"strconv"
	"strings"
)

// Consume reads a dedicated, line-oriented event stream. IDs need only be
// unique among in-flight calls. No raw line is included in errors or metrics.
func (m *Monitor) Consume(in io.Reader) error {
	pending := map[string]func(string, string, string){}
	defer func() {
		for _, finish := range pending {
			finish("UNAVAILABLE", "", "")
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
		case "begin":
			if len(f) != 3 || len(f[1]) > 64 || pending[f[1]] != nil || len(pending) >= 16384 || !methodPath.MatchString(f[2]) {
				return bad
			}
			pending[f[1]] = m.BeginRPC(f[2])
		case "end":
			if (len(f) != 3 && len(f) != 5) || pending[f[1]] == nil || !statusName.MatchString(f[2]) {
				return bad
			}
			if len(f) == 3 {
				f = append(f, "", "")
			}
			pending[f[1]](f[2], f[3], f[4])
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
			count := map[string]int{"bytes": 2, "nat": 4, "transport": 5}[f[0]]
			if len(f) != count+1 {
				return bad
			}
			var v [5]uint64
			for i, s := range f[1:] {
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
				m.SetTransport(Transport{v[0], v[1], v[2], float64(v[3]) / 1000, float64(v[4]) / 100})
			}
		default:
			return bad
		}
	}
	return scanner.Err()
}
