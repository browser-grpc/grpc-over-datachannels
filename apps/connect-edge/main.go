package main

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"connectrpc.com/connect/v2/connecthttp"
	dc "github.com/browser-grpc/grpc-over-datachannels/go"
	"github.com/browser-grpc/grpc-over-datachannels/go/monitoring"
	rtc "github.com/browser-grpc/grpc-over-datachannels/webrtc/go"
)

type traceLog struct{}

func (traceLog) OnStart(kind, method, id, span, parent string) {
	log.Printf("start %s %s trace=%s span=%s parent=%s", kind, method, id, span, parent)
}
func (traceLog) OnEnd(kind, method, id, span, status string, ms float64) {
	log.Printf("end %s %s trace=%s span=%s status=%s duration_ms=%.3f", kind, method, id, span, status, ms)
}

func protocols(clear bool) *http.Protocols {
	p := new(http.Protocols)
	p.SetHTTP1(true)
	p.SetHTTP2(true)
	p.SetUnencryptedHTTP2(clear)
	return p
}

func backendClient(raw, ca string, ws bool) (*http.Client, error) {
	u, err := url.Parse(raw)
	if err != nil || u.Host == "" || u.User != nil || (u.Scheme != "http" && u.Scheme != "https") || u.RawQuery != "" || u.Fragment != "" {
		return nil, errors.New("expected an HTTP(S) backend URL without credentials, query or fragment")
	}
	config := &tls.Config{MinVersion: tls.VersionTLS12}
	if ca != "" {
		pem, err := os.ReadFile(ca)
		if err != nil {
			return nil, err
		}
		config.RootCAs = x509.NewCertPool()
		if !config.RootCAs.AppendCertsFromPEM(pem) {
			return nil, errors.New("invalid CA bundle")
		}
	}
	p := protocols(u.Scheme == "http" && !ws)
	if u.Scheme == "http" && !ws {
		p.SetHTTP1(false)
	}
	tr := &http.Transport{TLSClientConfig: config, Protocols: p, IdleConnTimeout: 90 * time.Second}
	return &http.Client{Transport: tr, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}, nil
}

// The command is always supplied by the operator. Nothing on the wire
// selects the executable, its arguments, the binding or the backend.
func child(ctx context.Context, args []string) (dc.Transport, <-chan error, error) {
	if len(args) == 0 {
		return nil, nil, errors.New("expected -- COMMAND [ARG ...] for the generated stdio endpoint")
	}
	cmd := exec.CommandContext(ctx, args[0], args[1:]...)
	cmd.Stderr = os.Stderr
	r, e := cmd.StdoutPipe()
	if e != nil {
		return nil, nil, e
	}
	w, e := cmd.StdinPipe()
	if e != nil {
		return nil, nil, e
	}
	if e = cmd.Start(); e != nil {
		return nil, nil, e
	}
	result := make(chan error, 1)
	go func() { result <- cmd.Wait() }()
	return dc.NewStreamTransport(r, w), result, nil
}

func verifyBearer(auth *dc.RendezvousAuth) dc.ClientInterceptor {
	return func(ctx context.Context, info dc.CallInfo) (context.Context, *dc.StatusError) {
		token, ok := strings.CutPrefix(info.Metadata["authorization"], "Bearer ")
		if _, err := auth.VerifyRendezvousToken(token); !ok || err != nil {
			return ctx, dc.NewStatus(dc.CodeUnauthenticated, "invalid bearer token")
		}
		return ctx, nil
	}
}

func run() error {
	mode := flag.String("mode", "", "client, listen, or gateway")
	file := flag.String("binding", "", "generated .connect.json or .dcs1.json")
	dcName := flag.String("dc-codec", "protobuf", "DataChannel or stdio codec: protobuf or dcs1")
	httpName := flag.String("http-codec", "protobuf", "Connect HTTP and WebSocket codec: protobuf or dcs1")
	descriptor := flag.String("dcs1-descriptor", "", "local FileDescriptorSet or DCS1 binding, defaults to -binding")
	backend := flag.String("backend", "", "upstream Connect URL for client and gateway")
	addr := flag.String("listen", "127.0.0.1:0", "listener or gateway address")
	cert := flag.String("tls-cert", "", "listener PEM certificate")
	key := flag.String("tls-key", "", "listener PEM private key")
	ca := flag.String("ca", "", "trusted upstream PEM roots")
	ws := flag.Bool("websocket", false, "use Connect WebSocket for client/bidi streams")
	origin := flag.String("origin", "", "additional browser origin allowed by listener or signaling")
	monitor := flag.String("monitor", "", "optional loopback dashboard address, e.g. 127.0.0.1:0")
	trace := flag.Bool("trace", false, "log RPC trace IDs and statuses to stderr")
	passkey := flag.Bool("passkey", false, "verify each access token at the passwordless issuer")
	authEnv := flag.String("auth-env", "", "environment variable holding the rendezvous token secret")
	issuer := flag.String("issuer", "", "required token issuer when auth is enabled")
	audience := flag.String("audience", "", "required token audience when auth is enabled")
	turn := flag.String("turn", "", "gateway TURN host:port, credentials via TURN_USERNAME and TURN_PASSWORD")
	flag.Parse()
	if *mode != "listen" && *mode != "client" && *mode != "gateway" {
		return errors.New("expected -mode client, listen, or gateway")
	}
	if (*cert == "") != (*key == "") {
		return errors.New("set both -tls-cert and -tls-key")
	}
	raw, err := os.ReadFile(*file)
	if err != nil {
		return err
	}
	specs, err := routes(raw)
	if err != nil {
		return err
	}
	schema, err := openCodecs(specs, raw, *descriptor, *dcName, *httpName)
	if err != nil {
		return err
	}
	if schema != nil {
		defer schema.Close()
	}
	var dcCodec, httpCodec dc.DCS1Schema
	if *dcName == "dcs1" {
		dcCodec = schema
	}
	if *httpName == "dcs1" {
		httpCodec = schema
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	var auth *dc.RendezvousAuth
	var inspect dc.ClientInterceptor
	if *passkey {
		if *authEnv != "" {
			return errors.New("choose one authentication mode")
		}
		inspect, err = passkeyPolicy(*issuer, *audience, http.Client{})
		if err != nil {
			return err
		}
	}
	if *authEnv != "" {
		secret := os.Getenv(*authEnv)
		if secret == "" || *issuer == "" || *audience == "" {
			return errors.New("rendezvous auth requires a populated secret, -issuer and -audience")
		}
		// Children need only the verified per-call metadata.
		if err := os.Unsetenv(*authEnv); err != nil {
			return err
		}
		auth = &dc.RendezvousAuth{Secret: []byte(secret), Issuer: *issuer, Audience: *audience}
	}
	if *trace {
		dc.SetTracer(traceLog{})
	}
	var mon *monitoring.Listener
	if *monitor != "" {
		mon, err = monitoring.Listen(monitoring.Options{Address: *monitor, Dashboard: true, Metrics: true})
		if err != nil {
			return err
		}
		defer mon.Close()
		log.Printf("monitor http://%s", mon.Address)
	}
	var origins []string
	if *origin != "" {
		u, e := url.Parse(*origin)
		if e != nil || u.Host == "" || u.User != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Scheme+"://"+u.Host != *origin || strings.Contains(*origin, "*") {
			return errors.New("expected one exact http(s) origin")
		}
		origins = []string{*origin}
	}
	headers := []string{"authorization", "traceparent", "tracestate", "x-echo", "x-echo-trailer"}
	if httpCodec != nil {
		headers = append(headers, schemaHeader)
	}
	var handler http.Handler
	var closed <-chan error
	if *mode == "listen" {
		tr, result, e := child(ctx, flag.Args())
		if e != nil {
			return e
		}
		closed = result
		tr, e = wrapCodec(dcCodec, tr)
		if e != nil {
			return e
		}
		ch := dc.NewChannel(tr)
		defer ch.Endpoint().Close()
		if auth != nil {
			ch.AddClientInterceptor(verifyBearer(auth))
		}
		if inspect != nil {
			ch.AddClientInterceptor(inspect)
		}
		handler = listenerWithCodec(specs, ch, mon, httpCodec, codecOptions(httpCodec, *ws, headers, origins)...)
	} else {
		hc, e := backendClient(*backend, *ca, *ws)
		if e != nil {
			return e
		}
		defer hc.CloseIdleConnections()
		server := forwardWithCodec(specs, connecthttp.NewTransport(hc, *backend, codecOptions(httpCodec, *ws, nil, nil)...), httpCodec)
		if mon != nil {
			server.SetMonitor(mon.Monitor)
		}
		if auth != nil {
			server.SetRendezvousAuth(auth)
		}
		if inspect != nil {
			server.AddInterceptor(dc.Interceptor(inspect))
		}
		if *mode == "client" {
			tr, result, e := child(ctx, flag.Args())
			if e != nil {
				return e
			}
			tr, e = wrapCodec(dcCodec, tr)
			if e != nil {
				return e
			}
			defer server.ServeTransport(tr).Close()
			select {
			case <-ctx.Done():
				return nil
			case err := <-result:
				return err
			}
		}
		if flag.NArg() != 0 {
			return errors.New("gateway mode takes no subprocess")
		}
		config := dc.HttpSignalingOptions{OnError: func(e error) { log.Printf("peer: %v", e) }}
		if *turn != "" {
			config.PeerOptions.TurnServers = []rtc.TurnServerConfig{{Address: *turn, Username: os.Getenv("TURN_USERNAME"), Password: os.Getenv("TURN_PASSWORD")}}
		}
		if dcCodec != nil {
			config.FrameTransport = func(t dc.Transport) (dc.Transport, error) { return dcCodec.Wrap(t) }
		}
		cleanup, e := enableConnect(&config, raw)
		if e != nil {
			return e
		}
		defer cleanup()
		signaling, e := dc.NewHttpSignalingServer(server, config)
		if e != nil {
			return e
		}
		defer signaling.Close()
		handler = signaling.Handler
	}
	ln, e := net.Listen("tcp", *addr)
	if e != nil {
		return e
	}
	defer ln.Close()
	scheme := "http"
	tlsConfig := &tls.Config{MinVersion: tls.VersionTLS12}
	if *cert != "" {
		pair, e := tls.LoadX509KeyPair(*cert, *key)
		if e != nil {
			return e
		}
		tlsConfig.Certificates = []tls.Certificate{pair}
		scheme = "https"
	}
	srv := &http.Server{Protocols: protocols(*cert == ""), TLSConfig: tlsConfig, Handler: browserAccess(handler, scheme, *origin, headers), ReadHeaderTimeout: 10 * time.Second, IdleTimeout: 90 * time.Second}
	defer srv.Close()
	log.Printf("listening %s://%s", scheme, ln.Addr())
	done := make(chan error, 1)
	go func() {
		if *cert != "" {
			done <- srv.ServeTLS(ln, "", "")
		} else {
			done <- srv.Serve(ln)
		}
	}()
	select {
	case <-ctx.Done():
		return nil
	case err := <-closed:
		if err == nil {
			return io.ErrUnexpectedEOF
		}
		return err
	case err := <-done:
		return err
	}
}

func browserAccess(next http.Handler, scheme, origin string, headers []string) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		o := r.Header.Get("Origin")
		w.Header().Add("Vary", "Origin")
		if o != "" && o != scheme+"://"+r.Host {
			if o != origin {
				http.Error(w, "origin denied", http.StatusForbidden)
				return
			}
			w.Header().Set("Access-Control-Allow-Origin", origin)
			w.Header().Set("Access-Control-Allow-Methods", "POST, GET, OPTIONS")
			w.Header().Set("Access-Control-Allow-Headers", "content-type, connect-protocol-version, connect-timeout-ms, connect-accept-encoding, x-user-agent, x-grpc-web, grpc-timeout, grpc-encoding, grpc-accept-encoding, "+strings.Join(headers, ", "))
			w.Header().Set("Access-Control-Expose-Headers", "grpc-status, grpc-message, x-echo-trailer, trailer-x-echo-trailer, dc-struct-schema")
		}
		if r.Method == http.MethodOptions {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		next.ServeHTTP(w, r)
	})
}

func main() {
	log.SetFlags(0)
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
