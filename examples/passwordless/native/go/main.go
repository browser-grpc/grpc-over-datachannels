// Optional stdio server. Pin the issuer and its public P-256 JWK out of band.
package main

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"math/big"
	"net/http"
	"net/url"
	"os"
	"slices"
	"strings"
	"time"

	pb "example.com/vault/pb"
	dc "github.com/browser-grpc/grpc-over-datachannels/go"
	echo "github.com/browser-grpc/grpc-over-datachannels/go/examples"
	"github.com/golang-jwt/jwt/v5"
)

type claims struct {
	jwt.RegisteredClaims
	Scope   *string  `json:"scope"`
	Roles   []string `json:"roles"`
	Session string   `json:"sid"`
}

// Online mode delegates signature, expiry and session checks to the configured
// issuer on every RPC. Never follow redirects or fall back to offline mode.
func online(issuer string) func(context.Context, string, string, string) error {
	u, err := url.Parse(issuer)
	if err != nil || u.User != nil || u.Host == "" || u.Path != "" || u.RawQuery != "" || u.Fragment != "" ||
		!(u.Scheme == "https" || (u.Scheme == "http" && u.Hostname() == "localhost")) {
		panic("invalid issuer origin")
	}
	client := &http.Client{Timeout: 3 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	return func(ctx context.Context, provider, scope, role string) error {
		invalid := dc.NewStatus(dc.CodeUnauthenticated, "Valid bearer token required")
		value := dc.MetadataFromContext(ctx)["authorization"]
		if provider != "passkey" || !strings.HasPrefix(value, "Bearer ") || len(value) > 8199 {
			return invalid
		}
		req, err := http.NewRequestWithContext(ctx, "POST", issuer+"/auth/inspect", strings.NewReader("{}"))
		if err != nil {
			return invalid
		}
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Origin", issuer)
		req.Header.Set("Authorization", value)
		res, err := client.Do(req)
		if err != nil {
			return invalid
		}
		defer res.Body.Close()
		var c struct {
			Iss, Aud, Sub string
			Scopes, Roles []string
		}
		if res.StatusCode != 200 || json.NewDecoder(io.LimitReader(res.Body, 16384)).Decode(&c) != nil ||
			c.Iss != issuer || c.Aud != "example.Vault" || c.Sub == "" {
			return invalid
		}
		return grants(c.Scopes, c.Roles, scope, role)
	}
}

func grants(scopes, roles []string, scope, role string) error {
	denied := dc.NewStatus(dc.CodePermissionDenied, "Insufficient permissions")
	if role != "" && !slices.Contains(roles, role) {
		return denied
	}
	for _, s := range strings.Fields(scope) {
		if !slices.Contains(scopes, s) {
			return denied
		}
	}
	return nil
}

func verifier(issuer, jwk string) func(context.Context, string, string, string) error {
	if os.Getenv("VAULT_ONLINE") == "1" {
		return online(issuer)
	}
	var key struct{ Kty, Crv, X, Y string }
	if issuer == "" || json.Unmarshal([]byte(jwk), &key) != nil || key.Kty != "EC" || key.Crv != "P-256" {
		panic("invalid issuer or JWK")
	}
	point := func(value string) *big.Int {
		b, err := base64.RawURLEncoding.DecodeString(value)
		if err != nil || len(b) != 32 {
			panic("invalid JWK point")
		}
		return new(big.Int).SetBytes(b)
	}
	public := &ecdsa.PublicKey{Curve: elliptic.P256(), X: point(key.X), Y: point(key.Y)}
	if !public.Curve.IsOnCurve(public.X, public.Y) {
		panic("invalid JWK")
	}
	return func(ctx context.Context, provider, scope, role string) error {
		invalid := dc.NewStatus(dc.CodeUnauthenticated, "Valid bearer token required")
		raw, ok := strings.CutPrefix(dc.MetadataFromContext(ctx)["authorization"], "Bearer ")
		if !ok || provider != "passkey" || len(raw) > 8192 {
			return invalid
		}
		c := new(claims)
		token, err := jwt.ParseWithClaims(raw, c, func(t *jwt.Token) (any, error) { return public, nil },
			jwt.WithValidMethods([]string{"ES256"}), jwt.WithExpirationRequired(), jwt.WithIssuedAt(),
			jwt.WithIssuer(issuer), jwt.WithAudience("example.Vault"), jwt.WithStrictDecoding())
		if err != nil || !token.Valid || token.Header["typ"] != "at+jwt" || c.Subject == "" || c.Session == "" || c.ID == "" || c.IssuedAt == nil || c.Scope == nil {
			return invalid
		}
		return grants(strings.Split(*c.Scope, " "), c.Roles, scope, role)
	}
}

type vault struct {
	check func(context.Context, string, string, string) error
}

// The generated stream has already passed the method's scope/role check.
// Revalidate its session while waiting for input and before delivering data.
func (v vault) receive(ctx context.Context, recv func() (*pb.Request, error)) (*pb.Request, error) {
	if v.check == nil {
		return recv()
	}
	type result struct {
		request *pb.Request
		err     error
	}
	arrived := make(chan result, 1)
	go func() { r, e := recv(); arrived <- result{r, e} }()
	ticker := time.NewTicker(time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-ticker.C:
			if err := v.check(ctx, "passkey", "", ""); err != nil {
				return nil, err
			}
		case row := <-arrived:
			if err := v.check(ctx, "passkey", "", ""); err != nil {
				return nil, err
			}
			return row.request, row.err
		}
	}
}

func (vault) Read(context.Context, *pb.Request) (*pb.Reply, error) {
	return &pb.Reply{Message: "read"}, nil
}
func (vault) Write(context.Context, *pb.Request) (*pb.Reply, error) {
	return &pb.Reply{Message: "write"}, nil
}
func (vault) Watch(r *pb.Request, s pb.VaultWatchServer) error {
	return s.Send(&pb.Reply{Message: r.Message})
}
func (v vault) Collect(s pb.VaultCollectServer) error {
	for {
		_, err := v.receive(s.Context(), s.Recv)
		if errors.Is(err, io.EOF) {
			return s.SendAndClose(&pb.Reply{Message: "collected"})
		}
		if err != nil {
			return err
		}
	}
}
func (v vault) Chat(s pb.VaultChatServer) error {
	for {
		r, err := v.receive(s.Context(), s.Recv)
		if errors.Is(err, io.EOF) {
			return nil
		}
		if err != nil {
			return err
		}
		if err = s.Send(&pb.Reply{Message: r.Message}); err != nil {
			return err
		}
	}
}
func main() {
	transport := echo.NewStdioTransport(os.Stdout, os.Stdin)
	transport.OnEOF = func() { os.Exit(0) }
	server := dc.NewServer()
	check := verifier(os.Getenv("VAULT_ISSUER"), os.Getenv("VAULT_JWK"))
	service := vault{}
	if os.Getenv("VAULT_ONLINE") == "1" {
		service.check = check
	}
	pb.RegisterVaultServer(server, service, check)
	server.ServeTransport(transport)
	select {}
}
