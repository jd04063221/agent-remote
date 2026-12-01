package auth

import (
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"testing"
	"time"
)

func TestTailscaleServeAuthAntiSpoofAndACL(t *testing.T) {
	a := New(Config{
		Mode: ModeTailscaleServe,
		AllowedUsers: map[string]struct{}{
			"alice@example.com": {},
		},
	})

	// 1. Rejects non-loopback peer even if Tailscale-User-Login header is forged
	req := httptest.NewRequest(http.MethodGet, "/v1/ws", nil)
	req.RemoteAddr = "203.0.113.5:55555"
	req.Header.Set("Tailscale-User-Login", "alice@example.com")
	if _, err := a.VerifyRequest(req); err == nil {
		t.Fatal("expected non-loopback spoofed header to be rejected")
	}

	// 2. Rejects unauthorized Tailnet user on loopback
	req2 := httptest.NewRequest(http.MethodGet, "/v1/ws", nil)
	req2.RemoteAddr = "127.0.0.1:41234"
	req2.Header.Set("Tailscale-User-Login", "mallory@example.com")
	if _, err := a.VerifyRequest(req2); err == nil {
		t.Fatal("expected disallowed user to be rejected")
	}

	// 3. Accepts allowed Tailnet user via local tailscale serve proxy
	req3 := httptest.NewRequest(http.MethodGet, "/v1/ws", nil)
	req3.RemoteAddr = "127.0.0.1:41234"
	req3.Header.Set("Tailscale-User-Login", "alice@example.com")
	ident, err := a.VerifyRequest(req3)
	if err != nil || ident.UserLogin != "alice@example.com" {
		t.Fatalf("expected alice@example.com, got ident=%+v err=%v", ident, err)
	}

	// 4. Secondary Bearer token in tailscale-serve blocks local header spoofing without token
	aLayered := New(Config{
		Mode:         ModeTailscaleServe,
		AllowedUsers: map[string]struct{}{"alice@example.com": {}},
		DevToken:     "layered-secret",
	})
	if _, err := aLayered.VerifyRequest(req3); err == nil {
		t.Fatal("expected tailscale-serve with secondary token to reject header-only loopback request")
	}
	req3.Header.Set("Authorization", "Bearer layered-secret")
	if _, err := aLayered.VerifyRequest(req3); err != nil {
		t.Fatalf("expected tailscale-serve with valid secondary token to succeed: %v", err)
	}
}

func TestTailscaledWhoIsOverUnixSocket(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("tailscaled-whois authenticates over a Unix socket, which this node rejects on Windows by design")
	}
	sockPath := filepath.Join(t.TempDir(), "tailscaled.sock")
	ln, err := net.Listen("unix", sockPath)
	if err != nil {
		t.Fatalf("listen unix: %v", err)
	}
	defer ln.Close()

	srv := &http.Server{
		Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path != "/localapi/v0/whois" {
				http.NotFound(w, r)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"Node":{"ComputedName":"laptop.ts.net"},"UserProfile":{"LoginName":"bob@example.com"}}`))
		}),
	}
	go func() { _ = srv.Serve(ln) }()
	defer srv.Close()

	a := New(Config{
		Mode:           ModeTailscaleWhoIs,
		TailscaledSock: sockPath,
		AllowedUsers:   map[string]struct{}{"bob@example.com": {}},
	})

	req := httptest.NewRequest(http.MethodGet, "/v1/ws", nil)
	req.RemoteAddr = "100.64.0.10:51234"
	ident, err := a.VerifyRequest(req)
	if err != nil {
		t.Fatalf("expected whois auth to succeed: %v", err)
	}
	if ident.UserLogin != "bob@example.com" || ident.NodeName != "laptop.ts.net" {
		t.Fatalf("unexpected identity: %+v", ident)
	}
}

func makeSignedPubKeyRequest(t *testing.T, pub ed25519.PublicKey, priv ed25519.PrivateKey, host, reqPath string, ts int64, nonce string) *http.Request {
	t.Helper()
	pubB64 := base64.RawURLEncoding.EncodeToString(pub)
	tsStr := strconv.FormatInt(ts, 10)
	payload := fmt.Sprintf("agent-remote-auth-v1\n%s\n%s\n%s\n%s\n%s\n%s",
		http.MethodGet, host, reqPath, tsStr, nonce, pubB64)
	sig := ed25519.Sign(priv, []byte(payload))
	sigB64 := base64.RawURLEncoding.EncodeToString(sig)

	req := httptest.NewRequest(http.MethodGet, "http://"+host+reqPath, nil)
	req.Host = host
	req.Header.Set("Authorization", fmt.Sprintf("AR-Ed25519 pub=%s,ts=%s,nonce=%s,sig=%s",
		pubB64, tsStr, nonce, sigB64))
	return req
}

func TestPubKeyAuthSigningReplayAndHotReload(t *testing.T) {
	pub1, priv1, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("generate key 1: %v", err)
	}
	pub2, priv2, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("generate key 2: %v", err)
	}

	sshLine1 := "ssh-ed25519 " + base64.StdEncoding.EncodeToString(buildSSHEd25519Blob(pub1)) + " win-desktop"
	compactLine2 := "ed25519:" + base64.RawStdEncoding.EncodeToString(pub2) + " mac-laptop"

	keysFile := filepath.Join(t.TempDir(), "authorized_keys")
	if err := os.WriteFile(keysFile, []byte("# Comment\n"+sshLine1+"\n"), 0o600); err != nil {
		t.Fatalf("write authorized_keys: %v", err)
	}

	now := time.Unix(1_795_000_000, 0)
	a := New(Config{
		Mode:               ModePubKey,
		AuthorizedKeysFile: keysFile,
		NowFunc:            func() time.Time { return now },
	})

	// 1. Valid Ed25519 signed request succeeds and returns key comment as UserLogin
	req1 := makeSignedPubKeyRequest(t, pub1, priv1, "192.168.1.50:19420", "/v1/ws", now.Unix(), "0123456789abcdef0123456789abcdef")
	ident, err := a.VerifyRequest(req1)
	if err != nil {
		t.Fatalf("expected valid pubkey auth: %v", err)
	}
	if ident.UserLogin != "win-desktop" {
		t.Fatalf("expected win-desktop, got %+v", ident)
	}

	// 1b. Cross-host relay with mismatched Host header is rejected
	relayReq := makeSignedPubKeyRequest(t, pub1, priv1, "192.168.1.50:19420", "/v1/ws", now.Unix(), "99998888777766665555444433332222")
	relayReq.Host = "other-node:19420"
	if _, err := a.VerifyRequest(relayReq); err == nil {
		t.Fatal("expected cross-host relayed signature to be rejected")
	}

	// 2. Exact replay with same nonce is rejected (even after 110s because nonce TTL 300s > 2*60s skew)
	if _, err := a.VerifyRequest(req1); err == nil {
		t.Fatal("expected replayed nonce to be rejected")
	}

	// 3. Stale timestamp (>60s skew) is rejected
	staleReq := makeSignedPubKeyRequest(t, pub1, priv1, "192.168.1.50:19420", "/v1/ws", now.Unix()-90, "abcdef0123456789abcdef0123456789")
	if _, err := a.VerifyRequest(staleReq); err == nil {
		t.Fatal("expected expired timestamp to be rejected")
	}

	// 4. Unauthorized key2 is rejected before being added to authorized_keys
	unauthReq := makeSignedPubKeyRequest(t, pub2, priv2, "192.168.1.50:19420", "/v1/ws", now.Unix(), "11112222333344445555666677778888")
	if _, err := a.VerifyRequest(unauthReq); err == nil {
		t.Fatal("expected unauthorized key2 to be rejected")
	}

	// 5. Hot-reload: append key2 (compact ed25519: format) to authorized_keys file without recreating Authenticator
	if err := os.WriteFile(keysFile, []byte(sshLine1+"\n"+compactLine2+"\n"), 0o600); err != nil {
		t.Fatalf("update authorized_keys: %v", err)
	}
	// Bump mtime explicitly in case filesystem timestamp granularity is coarse
	futureTime := time.Now().Add(2 * time.Second)
	_ = os.Chtimes(keysFile, futureTime, futureTime)

	ident2, err := a.VerifyRequest(unauthReq)
	if err != nil {
		t.Fatalf("expected hot-reloaded key2 to succeed: %v", err)
	}
	if ident2.UserLogin != "mac-laptop" {
		t.Fatalf("expected mac-laptop, got %+v", ident2)
	}

	// 6. Token mode alias works identically to dev-token
	tokAuth := New(Config{Mode: ModeToken, DevToken: "ar_sk_secret123"})
	tokReq := httptest.NewRequest(http.MethodGet, "/v1/ws", nil)
	tokReq.Header.Set("Authorization", "Bearer ar_sk_secret123")
	if _, err := tokAuth.VerifyRequest(tokReq); err != nil {
		t.Fatalf("expected token mode alias to succeed: %v", err)
	}
}
func TestPubKeyExpectedHostsAndPerKeyIdentity(t *testing.T) {
	pub1, priv1, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("generate key 1: %v", err)
	}
	pub2, priv2, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("generate key 2: %v", err)
	}

	// Both keys deliberately carry the SAME human-readable comment.
	line1 := "ssh-ed25519 " + base64.StdEncoding.EncodeToString(buildSSHEd25519Blob(pub1)) + " shared-label"
	line2 := "ssh-ed25519 " + base64.StdEncoding.EncodeToString(buildSSHEd25519Blob(pub2)) + " shared-label"
	keysFile := filepath.Join(t.TempDir(), "authorized_keys")
	if err := os.WriteFile(keysFile, []byte(line1+"\n"+line2+"\n"), 0o600); err != nil {
		t.Fatalf("write authorized_keys: %v", err)
	}

	now := time.Unix(1_795_000_000, 0)
	a := New(Config{
		Mode:               ModePubKey,
		AuthorizedKeysFile: keysFile,
		ExpectedHosts:      map[string]struct{}{"node-a.example.ts.net": {}},
		NowFunc:            func() time.Time { return now },
	})

	// 1. A signature produced for this node's declared Host is accepted.
	okReq := makeSignedPubKeyRequest(t, pub1, priv1, "node-a.example.ts.net", "/v1/ws", now.Unix(), "aaaa0000aaaa0000aaaa0000aaaa0000")
	ident1, err := a.VerifyRequest(okReq)
	if err != nil {
		t.Fatalf("expected expected-host request to succeed: %v", err)
	}
	if ident1.UserLogin != "shared-label" {
		t.Fatalf("unexpected user login: %+v", ident1)
	}

	// 2. A perfectly valid signature minted for ANOTHER node is refused here, which is the point
	//    of binding Host: without the allowlist the node has no ground truth to compare against.
	relayed := makeSignedPubKeyRequest(t, pub1, priv1, "node-b.example.ts.net", "/v1/ws", now.Unix(), "bbbb1111bbbb1111bbbb1111bbbb1111")
	if _, err := a.VerifyRequest(relayed); err == nil {
		t.Fatal("expected a signature bound to another host to be rejected")
	}

	// 3. Two keys sharing a comment must still be distinct identities for session ownership.
	ident2Req := makeSignedPubKeyRequest(t, pub2, priv2, "node-a.example.ts.net", "/v1/ws", now.Unix(), "cccc2222cccc2222cccc2222cccc2222")
	ident2, err := a.VerifyRequest(ident2Req)
	if err != nil {
		t.Fatalf("expected second key to authenticate: %v", err)
	}
	if ident1.KeyID == "" || ident2.KeyID == "" {
		t.Fatalf("expected per-key identities, got %q and %q", ident1.KeyID, ident2.KeyID)
	}
	if ident1.KeyID == ident2.KeyID {
		t.Fatalf("two distinct keys shared KeyID %q; sessions would leak across keys", ident1.KeyID)
	}

	// 4. With no ExpectedHosts configured the node keeps accepting any Host (documented default).
	open := New(Config{
		Mode:               ModePubKey,
		AuthorizedKeysFile: keysFile,
		NowFunc:            func() time.Time { return now },
	})
	anyHost := makeSignedPubKeyRequest(t, pub1, priv1, "whatever.example", "/v1/ws", now.Unix(), "dddd3333dddd3333dddd3333dddd3333")
	if _, err := open.VerifyRequest(anyHost); err != nil {
		t.Fatalf("expected unrestricted default to accept any host: %v", err)
	}
}
