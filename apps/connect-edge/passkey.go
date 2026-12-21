package main

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"

	dc "github.com/browser-grpc/grpc-over-datachannels/go"
)

// Check the current access token and session at the configured passwordless
// issuer on every call. Long-lived streams still need service-side rechecks.
func passkeyPolicy(issuer, audience string, client http.Client) (dc.ClientInterceptor, error) {
	u, err := url.Parse(issuer)
	if err != nil || u.Host == "" || u.User != nil || u.Scheme+"://"+u.Host != issuer ||
		!(u.Scheme == "https" || u.Scheme == "http" && u.Hostname() == "localhost") || audience == "" {
		return nil, errors.New("passkey inspection requires an HTTPS issuer origin and audience")
	}
	client.Timeout = 3 * time.Second
	client.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	return func(ctx context.Context, info dc.CallInfo) (context.Context, *dc.StatusError) {
		invalid := dc.NewStatus(dc.CodeUnauthenticated, "valid access token required")
		value := info.Metadata["authorization"]
		if !strings.HasPrefix(value, "Bearer ") || len(value) > 8199 {
			return ctx, invalid
		}
		req, err := http.NewRequestWithContext(ctx, "POST", issuer+"/auth/inspect", strings.NewReader("{}"))
		if err != nil {
			return ctx, invalid
		}
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Origin", issuer)
		req.Header.Set("Authorization", value)
		resp, err := client.Do(req)
		if err != nil {
			return ctx, invalid
		}
		defer resp.Body.Close()
		var claims struct{ Iss, Aud, Sub string }
		if resp.StatusCode != 200 || json.NewDecoder(io.LimitReader(resp.Body, 16384)).Decode(&claims) != nil ||
			claims.Iss != issuer || claims.Aud != audience || claims.Sub == "" {
			return ctx, invalid
		}
		return ctx, nil
	}, nil
}
