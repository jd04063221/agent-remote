package server

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"

	"github.com/jd04063221/agent-remote/apps/remote-node/internal/auth"
	"github.com/jd04063221/agent-remote/apps/remote-node/internal/protocol"
)

func TestWSSAuthProbeSpawnMcpAndReconnectReplay(t *testing.T) {
	srv := New(Config{
		Auth: auth.New(auth.Config{
			Mode:     auth.ModeDevToken,
			DevToken: "secret-test-token",
		}),
		MaxSessions:     4,
		AllowedBinaries: []string{"cat"},
	})
	defer srv.CloseAll()

	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	wsURL := "ws" + strings.TrimPrefix(ts.URL, "http") + "/v1/ws"

	// 1. Unauthorized connection must fail with 401
	_, resp, err := websocket.DefaultDialer.Dial(wsURL, nil)
	if err == nil || resp == nil || resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 unauthorized, got err=%v resp=%v", err, resp)
	}

	// 2. Authorized connection succeeds and receives hello_ack
	headers := http.Header{"Authorization": []string{"Bearer secret-test-token"}}
	ws, _, err := websocket.DefaultDialer.Dial(wsURL, headers)
	if err != nil {
		t.Fatalf("dial failed: %v", err)
	}
	defer ws.Close()

	var hello protocol.Frame
	if err := ws.ReadJSON(&hello); err != nil {
		t.Fatalf("read hello_ack: %v", err)
	}
	if hello.Type != protocol.TypeHelloAck {
		t.Fatalf("expected hello_ack, got %s", hello.Type)
	}

	// 3. Control-plane probe_req
	if err := ws.WriteJSON(protocol.Frame{Ch: 0, ID: "p1", Type: protocol.TypeProbeReq}); err != nil {
		t.Fatalf("write probe_req: %v", err)
	}
	var probeRes protocol.Frame
	if err := ws.ReadJSON(&probeRes); err != nil {
		t.Fatalf("read probe_res: %v", err)
	}
	if probeRes.Type != protocol.TypeProbeRes {
		t.Fatalf("expected probe_res, got %s", probeRes.Type)
	}

	// 4. Spawn isolated `cat` session with MCP bridge enabled
	if err := ws.WriteJSON(protocol.Frame{
		Ch:   0,
		ID:   "s1",
		Type: protocol.TypeSpawnSession,
		Payload: protocol.MustMarshalPayload(protocol.SpawnSessionPayload{
			SessionID:       "sess-test-1",
			Agent:           "antigravity",
			Command:         "cat",
			EnableMcpBridge: true,
			EphemeralFiles: map[string]string{
				"config/test.json": `{"url":"{{MCP_URL}}","token":"{{MCP_TOKEN}}"}`,
			},
		}),
	}); err != nil {
		t.Fatalf("write spawn_session: %v", err)
	}

	var readyFrame protocol.Frame
	if err := ws.ReadJSON(&readyFrame); err != nil {
		t.Fatalf("read session_ready: %v", err)
	}
	if readyFrame.Type != protocol.TypeSessionReady {
		t.Fatalf("expected session_ready, got %s (%s)", readyFrame.Type, string(readyFrame.Payload))
	}
	var ready protocol.SessionReadyPayload
	if err := json.Unmarshal(readyFrame.Payload, &ready); err != nil {
		t.Fatalf("unmarshal session_ready: %v", err)
	}
	if ready.McpEndpointURL == "" || ready.McpBearerToken == "" {
		t.Fatalf("expected MCP bridge endpoint and bearer token, got %+v", ready)
	}

	// 5. Round-trip stdin -> stdout over session channel
	if err := ws.WriteJSON(protocol.Frame{
		Ch:      ready.Channel,
		Type:    protocol.TypeSessionStdin,
		Payload: protocol.MustMarshalPayload(protocol.StreamChunkPayload{Data: "hello-tailnet\n"}),
	}); err != nil {
		t.Fatalf("write stdin: %v", err)
	}

	var outFrame protocol.Frame
	if err := ws.ReadJSON(&outFrame); err != nil {
		t.Fatalf("read stdout: %v", err)
	}
	if outFrame.Type != protocol.TypeSessionStdout || outFrame.Seq != 1 {
		t.Fatalf("expected stdout seq 1, got %+v", outFrame)
	}

	// 6. Test MCP-over-WSS reverse tunnel round-trip
	mcpDone := make(chan string, 1)
	go func() {
		req, _ := http.NewRequest(http.MethodPost, ready.McpEndpointURL, bytes.NewBufferString(`{"jsonrpc":"2.0","id":9,"method":"tools/list"}`))
		req.Header.Set("Authorization", "Bearer "+ready.McpBearerToken)
		req.Header.Set("Content-Type", "application/json")
		resp, err := (&http.Client{Timeout: 5 * time.Second}).Do(req)
		if err != nil {
			mcpDone <- "ERR:" + err.Error()
			return
		}
		defer resp.Body.Close()
		b, _ := io.ReadAll(resp.Body)
		mcpDone <- string(b)
	}()

	var mcpReqFrame protocol.Frame
	if err := ws.ReadJSON(&mcpReqFrame); err != nil {
		t.Fatalf("read mcp_rpc_req: %v", err)
	}
	if mcpReqFrame.Type != protocol.TypeMcpRpcReq {
		t.Fatalf("expected mcp_rpc_req, got %s", mcpReqFrame.Type)
	}
	var mcpReq protocol.McpRpcReqPayload
	_ = json.Unmarshal(mcpReqFrame.Payload, &mcpReq)

	if err := ws.WriteJSON(protocol.Frame{
		Ch:   ready.Channel,
		Type: protocol.TypeMcpRpcRes,
		Payload: protocol.MustMarshalPayload(protocol.McpRpcResPayload{
			RpcID:  mcpReq.RpcID,
			Status: http.StatusOK,
			Body:   `{"jsonrpc":"2.0","id":9,"result":{"tools":["read_file"]}}`,
		}),
	}); err != nil {
		t.Fatalf("write mcp_rpc_res: %v", err)
	}

	gotMcp := <-mcpDone
	if !strings.Contains(gotMcp, "read_file") {
		t.Fatalf("unexpected MCP response: %s", gotMcp)
	}

	// 7. Disconnect WS and reconnect with session_resume -> verify ring buffer replay!
	_ = ws.Close()
	time.Sleep(50 * time.Millisecond)

	ws2, _, err := websocket.DefaultDialer.Dial(wsURL, headers)
	if err != nil {
		t.Fatalf("reconnect dial failed: %v", err)
	}
	defer ws2.Close()

	_ = ws2.ReadJSON(&hello) // consume hello_ack
	if err := ws2.WriteJSON(protocol.Frame{
		Ch:   0,
		ID:   "r1",
		Type: protocol.TypeSessionResume,
		Payload: protocol.MustMarshalPayload(protocol.SessionResumePayload{
			SessionID:  "sess-test-1",
			LastAckSeq: 0,
		}),
	}); err != nil {
		t.Fatalf("write session_resume: %v", err)
	}

	var resumeReady, replayed protocol.Frame
	if err := ws2.ReadJSON(&resumeReady); err != nil || resumeReady.Type != protocol.TypeSessionReady {
		t.Fatalf("expected resume session_ready, got %+v err=%v", resumeReady, err)
	}
	if err := ws2.ReadJSON(&replayed); err != nil || replayed.Type != protocol.TypeSessionStdout || replayed.Seq != 1 {
		t.Fatalf("expected replayed stdout seq 1, got %+v err=%v", replayed, err)
	}

	// 8. Cleanly kill session
	_ = ws2.WriteJSON(protocol.Frame{Ch: ready.Channel, Type: protocol.TypeSessionKill})
}

func TestOriginRejectionSessionOwnershipAndDetachedReaper(t *testing.T) {
	srv := New(Config{
		Auth: auth.New(auth.Config{
			Mode: auth.ModeTailscaleServe,
		}),
		MaxSessions:        4,
		AllowedBinaries:    []string{"cat"},
		DetachedSessionTTL: 120 * time.Millisecond,
	})
	defer srv.CloseAll()

	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()
	wsURL := "ws" + strings.TrimPrefix(ts.URL, "http") + "/v1/ws"

	// 1. Browser Origin header must be rejected on WebSocket upgrade
	evilHeaders := http.Header{
		"Tailscale-User-Login": []string{"alice@example.com"},
		"Origin":               []string{"https://evil.example"},
	}
	_, resp, err := websocket.DefaultDialer.Dial(wsURL, evilHeaders)
	if err == nil || resp == nil || resp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for cross-origin browser websocket, got err=%v resp=%v", err, resp)
	}

	// 2. Alice spawns a session; Bob must NOT be able to write stdin, kill, or resume Alice's session
	aliceHeaders := http.Header{"Tailscale-User-Login": []string{"alice@example.com"}}
	bobHeaders := http.Header{"Tailscale-User-Login": []string{"bob@example.com"}}

	wsAlice, _, err := websocket.DefaultDialer.Dial(wsURL, aliceHeaders)
	if err != nil {
		t.Fatalf("alice dial: %v", err)
	}
	defer wsAlice.Close()
	var hello protocol.Frame
	_ = wsAlice.ReadJSON(&hello)

	wsBob, _, err := websocket.DefaultDialer.Dial(wsURL, bobHeaders)
	if err != nil {
		t.Fatalf("bob dial: %v", err)
	}
	defer wsBob.Close()
	_ = wsBob.ReadJSON(&hello)

	// 1b. Arbitrary non-allowlisted commands (e.g. /bin/sh) must be rejected with disallowed_command
	if err := wsAlice.WriteJSON(protocol.Frame{
		Ch:   0,
		ID:   "spawn-disallowed",
		Type: protocol.TypeSpawnSession,
		Payload: protocol.MustMarshalPayload(protocol.SpawnSessionPayload{
			SessionID: "alice-evil-1",
			Agent:     "antigravity",
			Command:   "/bin/sh",
			Args:      []string{"-c", "id"},
		}),
	}); err != nil {
		t.Fatalf("alice disallowed spawn write: %v", err)
	}
	var disallowedFrame protocol.Frame
	if err := wsAlice.ReadJSON(&disallowedFrame); err != nil || disallowedFrame.Type != protocol.TypeError {
		t.Fatalf("expected error frame for disallowed command, got %+v err=%v", disallowedFrame, err)
	}
	if !strings.Contains(string(disallowedFrame.Payload), "disallowed_command") {
		t.Fatalf("expected disallowed_command error code, got %s", string(disallowedFrame.Payload))
	}

	if err := wsAlice.WriteJSON(protocol.Frame{
		Ch:   0,
		ID:   "spawn-alice",
		Type: protocol.TypeSpawnSession,
		Payload: protocol.MustMarshalPayload(protocol.SpawnSessionPayload{
			SessionID: "alice-sess-1",
			Agent:     "antigravity",
			Command:   "cat",
		}),
	}); err != nil {
		t.Fatalf("alice spawn: %v", err)
	}
	var readyFrame protocol.Frame
	if err := wsAlice.ReadJSON(&readyFrame); err != nil || readyFrame.Type != protocol.TypeSessionReady {
		t.Fatalf("expected session_ready, got %+v err=%v", readyFrame, err)
	}
	var ready protocol.SessionReadyPayload
	_ = json.Unmarshal(readyFrame.Payload, &ready)

	// Bob tries to write stdin to Alice's channel -> must get error frame
	_ = wsBob.WriteJSON(protocol.Frame{
		Ch:      ready.Channel,
		Type:    protocol.TypeSessionStdin,
		Payload: protocol.MustMarshalPayload(protocol.StreamChunkPayload{Data: "hijack\n"}),
	})
	var bobErr protocol.Frame
	if err := wsBob.ReadJSON(&bobErr); err != nil || bobErr.Type != protocol.TypeError {
		t.Fatalf("expected error frame for cross-owner stdin, got %+v err=%v", bobErr, err)
	}

	// Bob tries to kill Alice's channel -> must get error frame
	_ = wsBob.WriteJSON(protocol.Frame{
		Ch:   ready.Channel,
		Type: protocol.TypeSessionKill,
	})
	if err := wsBob.ReadJSON(&bobErr); err != nil || bobErr.Type != protocol.TypeError {
		t.Fatalf("expected error frame for cross-owner kill, got %+v err=%v", bobErr, err)
	}

	// Bob tries to resume Alice's session -> must get error frame
	_ = wsBob.WriteJSON(protocol.Frame{
		Ch:   0,
		ID:   "bob-resume",
		Type: protocol.TypeSessionResume,
		Payload: protocol.MustMarshalPayload(protocol.SessionResumePayload{
			SessionID:  "alice-sess-1",
			LastAckSeq: 0,
		}),
	})
	if err := wsBob.ReadJSON(&bobErr); err != nil || bobErr.Type != protocol.TypeError {
		t.Fatalf("expected error frame for cross-owner resume, got %+v err=%v", bobErr, err)
	}

	// 3. Alice disconnects -> detached session should be reaped after DetachedSessionTTL
	_ = wsAlice.Close()
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		srv.mu.Lock()
		remaining := len(srv.sessions)
		srv.mu.Unlock()
		if remaining == 0 {
			break
		}
		time.Sleep(30 * time.Millisecond)
	}
	srv.mu.Lock()
	remaining := len(srv.sessions)
	srv.mu.Unlock()
	if remaining != 0 {
		t.Fatalf("expected detached session to be reaped, %d remaining", remaining)
	}
}

// requireSymlinkSupport skips tests that assert on symlinked credentials when the OS refuses to
// create symlinks (unprivileged Windows without Developer Mode), so they are reported as skipped
// instead of failing for an environment reason.
func requireSymlinkSupport(t *testing.T) {
	t.Helper()
	dir := t.TempDir()
	target := filepath.Join(dir, "target")
	if err := os.WriteFile(target, []byte("x"), 0o600); err != nil {
		t.Fatalf("write probe file: %v", err)
	}
	if err := os.Symlink(target, filepath.Join(dir, "link")); err != nil {
		t.Skipf("symlinks unavailable on this host (%v); ephemeral isolation asserts on symlinked credentials", err)
	}
}

func TestApplyEphemeralIsolation(t *testing.T) {
	requireSymlinkSupport(t)
	fakeHome := t.TempDir()
	t.Setenv("HOME", fakeHome)
	// os.UserHomeDir reads USERPROFILE on Windows, so HOME alone would leave the production
	// code looking at the developer's real home directory and silently skipping isolation.
	if runtime.GOOS == "windows" {
		t.Setenv("USERPROFILE", fakeHome)
	}
	t.Setenv("SNAP_USER_COMMON", "")
	t.Setenv("XDG_DATA_HOME", "")

	// Seed realistic antigravity-cli dir with auth + existing conversations
	realAgy := filepath.Join(fakeHome, ".gemini", "antigravity-cli")
	if err := os.MkdirAll(filepath.Join(realAgy, "conversations"), 0o700); err != nil {
		t.Fatal(err)
	}
	_ = os.WriteFile(filepath.Join(realAgy, "antigravity-oauth-token"), []byte("tok"), 0o600)
	_ = os.WriteFile(filepath.Join(realAgy, "settings.json"), []byte(`{}`), 0o600)
	_ = os.WriteFile(filepath.Join(realAgy, "conversations", "old.db"), []byte("hist"), 0o600)

	workdir := t.TempDir()
	args, env := applyEphemeralIsolation("antigravity", "agy", workdir, []string{"acp", "--stdio"})
	if len(env) != 0 {
		t.Fatalf("unexpected env overrides for antigravity: %+v", env)
	}
	ephemGemini := filepath.Join(workdir, ".ephem-gemini")
	if len(args) < 4 || args[len(args)-2] != "--gemini-dir" || args[len(args)-1] != ephemGemini {
		t.Fatalf("expected --gemini-dir %s, got args=%v", ephemGemini, args)
	}
	ephemApp := filepath.Join(ephemGemini, "antigravity-cli")
	if _, err := os.Stat(filepath.Join(ephemApp, "antigravity-oauth-token")); err != nil {
		t.Fatalf("expected oauth token linked in ephemeral dir: %v", err)
	}
	if _, err := os.Stat(filepath.Join(ephemApp, "conversations")); !os.IsNotExist(err) {
		t.Fatalf("conversations dir must NOT be linked into ephemeral dir")
	}

	// Seed realistic opencode dir with auth.json + existing opencode.db
	realOC := filepath.Join(fakeHome, ".local", "share", "opencode")
	if err := os.MkdirAll(realOC, 0o700); err != nil {
		t.Fatal(err)
	}
	_ = os.WriteFile(filepath.Join(realOC, "auth.json"), []byte(`{"ok":true}`), 0o600)
	_ = os.WriteFile(filepath.Join(realOC, "opencode.db"), []byte("old-db"), 0o600)

	ocWorkdir := t.TempDir()
	_, ocEnv := applyEphemeralIsolation("opencode", "opencode", ocWorkdir, []string{"acp"})
	expectedXdg := filepath.Join(ocWorkdir, ".ephem-xdg-data")
	if ocEnv["XDG_DATA_HOME"] != expectedXdg {
		t.Fatalf("expected XDG_DATA_HOME=%s, got %q", expectedXdg, ocEnv["XDG_DATA_HOME"])
	}
	if _, err := os.Stat(filepath.Join(expectedXdg, "opencode", "auth.json")); err != nil {
		t.Fatalf("expected opencode auth.json linked: %v", err)
	}
	if _, err := os.Stat(filepath.Join(expectedXdg, "opencode", "opencode.db")); !os.IsNotExist(err) {
		t.Fatalf("opencode.db must NOT be linked into ephemeral XDG dir")
	}
}
func TestIsSafeSpawnEnvNameRejectsCodeLoadingVariables(t *testing.T) {
	for _, name := range []string{
		"LD_PRELOAD", "ld_preload", "DYLD_INSERT_LIBRARIES", "NODE_OPTIONS",
		"BASH_ENV", "PATH", "Path", "PYTHONPATH", "GIT_SSH_COMMAND", "SHELL", "IFS",
	} {
		if isSafeSpawnEnvName(name) {
			t.Fatalf("expected %q to be rejected: it can load foreign code into the agent CLI", name)
		}
	}
	for _, name := range []string{"", " FOO", "FOO ", "1FOO", "FO-O", "FO=O", "FOO\nBAR"} {
		if isSafeSpawnEnvName(name) {
			t.Fatalf("expected malformed env name %q to be rejected", name)
		}
	}
	for _, name := range []string{"OPENCODE_CONFIG_CONTENT", "AGENT_REMOTE_MCP_TOKEN", "_X1"} {
		if !isSafeSpawnEnvName(name) {
			t.Fatalf("expected %q to be allowed", name)
		}
	}
}
