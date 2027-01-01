package monitoring

import (
	"context"
	_ "embed"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"strconv"
	"strings"
	"time"
)

//go:embed dashboard.html
var dashboard string

type Options struct {
	Address            string
	Dashboard, Metrics bool
}

type Listener struct {
	*Monitor
	Address string
	http    *http.Server
}

func (l *Listener) Close() error { return l.http.Close() }

// Listen binds only a numeric loopback IP. An empty address uses a free port.
func Listen(o Options) (*Listener, error) {
	if o.Address == "" {
		o.Address = "127.0.0.1:0"
	}
	host, port, err := net.SplitHostPort(o.Address)
	if err != nil || !net.ParseIP(host).IsLoopback() {
		return nil, fmt.Errorf("monitoring requires a loopback IP:port")
	}
	if _, err := strconv.ParseUint(port, 10, 16); err != nil {
		return nil, err
	}
	ln, err := net.Listen("tcp", o.Address)
	if err != nil {
		return nil, err
	}
	l := &Listener{Monitor: New(), Address: ln.Addr().String()}
	ctx, cancel := context.WithCancel(context.Background())
	l.http = &http.Server{Handler: l.handler(o), ReadHeaderTimeout: 3 * time.Second, IdleTimeout: 30 * time.Second, MaxHeaderBytes: 8192,
		BaseContext: func(net.Listener) context.Context { return ctx }}
	go func() { defer cancel(); _ = l.http.Serve(ln) }()
	return l, nil
}

func (l *Listener) handler(o Options) http.Handler {
	streams := make(chan struct{}, 8)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'")
		origin := r.Header.Get("Origin")
		if r.Host != l.Address || (origin != "" && origin != "http://"+l.Address) || r.Header.Get("Sec-Fetch-Site") == "cross-site" {
			http.Error(w, "forbidden", 403)
			return
		}
		if r.Method != "GET" {
			http.Error(w, "GET only", 405)
			return
		}
		rc := http.NewResponseController(w)
		_ = rc.SetWriteDeadline(time.Now().Add(5 * time.Second))
		switch r.URL.Path {
		case "/":
			if !o.Dashboard {
				http.NotFound(w, r)
				return
			}
			w.Header().Set("Content-Type", "text/html; charset=utf-8")
			io.WriteString(w, dashboard)
		case "/healthz", "/readyz":
			l.mu.Lock()
			ready := l.stats.Ready
			l.mu.Unlock()
			if r.URL.Path == "/readyz" && !ready {
				http.Error(w, "not ready", 503)
				return
			}
			io.WriteString(w, "ok\n")
		case "/metrics":
			if !o.Metrics {
				http.NotFound(w, r)
				return
			}
			w.Header().Set("Content-Type", "text/plain; version=0.0.4; charset=utf-8")
			metrics(w, l.Snapshot())
		case "/api/stats":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(l.Snapshot())
		case "/api/events":
			select {
			case streams <- struct{}{}:
				defer func() { <-streams }()
			default:
				http.Error(w, "too many subscribers", 429)
				return
			}
			w.Header().Set("Content-Type", "text/event-stream")
			ticker := time.NewTicker(time.Second)
			defer ticker.Stop()
			for {
				_ = rc.SetWriteDeadline(time.Now().Add(5 * time.Second))
				data, err := json.Marshal(l.Snapshot())
				if err != nil {
					return
				}
				if _, err = fmt.Fprintf(w, "data: %s\n\n", data); err != nil || rc.Flush() != nil {
					return
				}
				select {
				case <-r.Context().Done():
					return
				case <-ticker.C:
				}
			}
		default:
			http.NotFound(w, r)
		}
	})
}

func metrics(w io.Writer, s Snapshot) {
	// Gauges for the most recently sampled link. Connections can change
	// between reads. Neither trace IDs nor arbitrary keys become labels.
	for _, leg := range linkFields {
		for _, field := range leg.fields {
			if n, ok := s.Link[leg.name][field]; ok {
				name := "grpc_dc_link_" + leg.name + "_" + strings.TrimPrefix(field, leg.name+"_")
				if field == "handshake_rtt_ms" {
					fmt.Fprintf(w, "grpc_dc_link_tcp_handshake_rtt_seconds %g\n", float64(n)/1000)
				} else {
					fmt.Fprintf(w, "%s %d\n", name, n)
				}
			}
		}
	}
	fmt.Fprintf(w, "grpc_dc_peers %d\ngrpc_dc_sent_bytes_total %d\ngrpc_dc_received_bytes_total %d\n", s.Peers, s.Sent, s.Received)
	for _, v := range s.Methods {
		for _, x := range []struct {
			name  string
			value uint64
		}{{"active", v.Active}, {"calls_total", v.Calls}, {"errors_total", v.Errors}, {"canceled_total", v.Canceled}, {"deadlines_total", v.Deadlines}} {
			fmt.Fprintf(w, "grpc_dc_rpc_%s{method=%q} %d\n", x.name, v.Name, x.value)
		}
		for i, val := range []float64{v.P50, v.P95, v.P99} {
			fmt.Fprintf(w, "grpc_dc_rpc_duration_seconds{method=%q,quantile=%q} %g\n", v.Name, []string{"0.5", "0.95", "0.99"}[i], val/1000)
		}
	}
	if s.ICE != "" {
		fmt.Fprintf(w, "grpc_dc_ice_state{state=%q} 1\n", s.ICE)
	}
	if t := s.Transport; t != nil {
		fmt.Fprintf(w, "grpc_dc_direct_peers %d\ngrpc_dc_relay_peers %d\ngrpc_dc_loss_percent %g\n", t.Direct, t.Relayed, t.LossPercent)
		if !s.RTTUnknown {
			fmt.Fprintf(w, "grpc_dc_rtt_seconds %g\n", t.RTTMS/1000)
		}
		if !s.RetransmitsUnknown {
			fmt.Fprintf(w, "grpc_dc_retransmits_total %d\n", t.Retransmits)
		}
	}
	if m := s.Mesh; m != nil {
		fmt.Fprintf(w, "grpc_dc_mesh_state{state=%q} 1\ngrpc_dc_mesh_peers %d\n", m.State, m.Peers)
		fmt.Fprintf(w, "grpc_dc_mesh_udp_verified %d\ngrpc_dc_mesh_tcp_verified %d\n", m.UDP, m.TCP)
		fmt.Fprintf(w, "grpc_dc_mesh_misses %d\ngrpc_dc_mesh_recoveries_total %d\n", m.Missed, m.Recoveries)
		fmt.Fprintf(w, "grpc_dc_mesh_relay %d\ngrpc_dc_mesh_allocation %d\n", m.Relay, m.Allocation)
	}
	if r := s.Relay; r != nil {
		fmt.Fprintf(w, "grpc_dc_relay_state{state=%q} 1\n", r.State)
		if r.Limit > 0 {
			fmt.Fprintf(w, "grpc_dc_relay_allocations %d\ngrpc_dc_relay_limit %d\ngrpc_dc_relay_bytes_per_second %d\n", r.Allocations, r.Limit, r.BytesPerSecond)
		}
		if r.PerAllocationLimit > 0 {
			fmt.Fprintf(w, "grpc_dc_relay_per_allocation_bytes_per_second_limit %d\ngrpc_dc_relay_denied_total %d\n", r.PerAllocationLimit, r.Denied)
		}
		if r.LatencyUS > 0 {
			fmt.Fprintf(w, "grpc_dc_relay_latency_seconds %g\n", float64(r.LatencyUS)/1e6)
		}
	}
	if n := s.NAT; n != nil {
		mismatch := 0
		if n.Inconsistent {
			mismatch = 1
		}
		fmt.Fprintf(w, "grpc_dc_stun_inconsistent %d\n", mismatch)
		fmt.Fprintf(w, "grpc_dc_stun_mappings %d\ngrpc_dc_stun_refreshes_total %d\ngrpc_dc_stun_timeouts_total %d\n", n.Mappings, n.Refreshes, n.Timeouts)
	}
}
