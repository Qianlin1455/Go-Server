package tracemcp

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"GoServer/internal/trace"
	"github.com/modelcontextprotocol/go-sdk/mcp"
)

const fakeToken = "test-only-access"

func setupEnv(t *testing.T, url string) {
	t.Helper()
	t.Setenv("TRACE_API_URL", url)
	t.Setenv("TRACE_USER_ID", "42")
	t.Setenv("TRACE_PROJECT_ID", "7")
	t.Setenv("TRACE_TOKEN", fakeToken)
	t.Setenv("TRACE_QUEUE_DIR", t.TempDir())
}

func connect(t *testing.T, binary string) (*mcp.ClientSession, *exec.Cmd) {
	t.Helper()
	cmd := exec.Command(binary)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	client := mcp.NewClient(&mcp.Implementation{Name: "integration-test", Version: "1.0.0"}, nil)
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	session, err := client.Connect(ctx, &mcp.CommandTransport{Command: cmd}, nil)
	if err != nil {
		t.Fatalf("initialize: %v", err)
	}
	t.Cleanup(func() {
		_ = session.Close()
		if strings.Contains(stderr.String(), fakeToken) {
			t.Error("credential leaked on stderr")
		}
	})
	if session.InitializeResult().ServerInfo.Name != "go-server-trace" {
		t.Fatal("unexpected server")
	}
	return session, cmd
}

func call(t *testing.T, s *mcp.ClientSession, name string, args any, wantCode string) map[string]any {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 12*time.Second)
	defer cancel()
	got, err := s.CallTool(ctx, &mcp.CallToolParams{Name: name, Arguments: args})
	if err != nil {
		t.Fatalf("%s: %v", name, err)
	}
	data, ok := got.StructuredContent.(map[string]any)
	if !ok || data["code"] != wantCode || got.IsError != (data["delivery"] == "rejected" || data["message"] != nil) {
		t.Fatalf("%s: expected %s, got %#v", name, wantCode, got)
	}
	var text map[string]any
	if len(got.Content) != 1 || json.Unmarshal([]byte(got.Content[0].(*mcp.TextContent).Text), &text) != nil || !reflect.DeepEqual(text, data) {
		t.Fatal("text and structured output differ")
	}
	return data
}

func TestStdio(t *testing.T) {
	binary := filepath.Join(t.TempDir(), "trace-mcp.exe")
	if out, err := exec.CommandContext(t.Context(), "go", "build", "-o", binary, "../../cmd/trace-mcp").CombinedOutput(); err != nil {
		t.Fatalf("build: %v %s", err, out)
	}
	t.Run("initialize-list-call", func(t *testing.T) { testDemo(t, binary) })
	t.Run("offline-kill-restart", func(t *testing.T) { testRestart(t, binary) })
}

func testDemo(t *testing.T, binary string) {
	var demo struct {
		Session string            `json:"session_id"`
		Events  []json.RawMessage `json:"events"`
	}
	fixture, err := os.ReadFile("../../docs/Go-Server-v2.0-trace-demo.json")
	if err != nil || json.Unmarshal(fixture, &demo) != nil || len(demo.Events) != 10 {
		t.Fatal("invalid demo")
	}
	var mu sync.Mutex
	var state trace.SessionState
	requests := 0
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		if r.Header.Get("Authorization") != "Bearer "+fakeToken {
			t.Error("missing credentials")
			w.WriteHeader(401)
			return
		}
		if r.Method == "GET" && r.URL.Path == "/api/v1/users/me" {
			fmt.Fprint(w, `{"code":"SUCCESS","data":{"user_id":42}}`)
			return
		}
		body, _ := io.ReadAll(r.Body)
		event, err := trace.DecodeEvent(body)
		if err != nil || requests >= 20 {
			t.Error("unexpected event")
			w.WriteHeader(400)
			return
		}
		i := requests % 10
		expected, _ := trace.DecodeEvent(demo.Events[i])
		method, path := "PUT", "/api/v1/projects/7/trace-sessions/"+demo.Session
		if i > 0 {
			method, path = "POST", path+"/events"
		}
		if !reflect.DeepEqual(event, expected) || r.Method != method || r.URL.Path != path || r.Header.Get("Content-Type") != "application/json" {
			t.Errorf("event %d: received %s %s, %s", i+1, r.Method, r.URL.Path, body)
		}
		duplicate := requests >= 10
		if !duplicate {
			state, err = trace.Apply(state, event)
			if err != nil {
				t.Error(err)
				w.WriteHeader(409)
				return
			}
		}
		requests++
		if requests == 1 {
			w.WriteHeader(201)
		}
		fmt.Fprintf(w, `{"code":"SUCCESS","data":{"seq":"%d","last_seq":"%d","duplicate":%t,"status":"%s"}}`, i+1, state.LastSeq, duplicate, state.Status)
	}))
	defer server.Close()
	setupEnv(t, server.URL)
	s, _ := connect(t, binary)
	listed, err := s.ListTools(t.Context(), nil)
	if err != nil || len(listed.Tools) != 6 {
		t.Fatalf("tools/list: %v", err)
	}
	names := []string{"trace_check", "trace_finish", "trace_link", "trace_node", "trace_progress", "trace_start"}
	for _, tool := range listed.Tools {
		schema := tool.InputSchema.(map[string]any)
		properties := schema["properties"].(map[string]any)
		if !slices.Contains(names, tool.Name) || schema["additionalProperties"] != false || properties["token"] != nil || properties["user_id"] != nil {
			t.Fatalf("bad tool schema for %s", tool.Name)
		}
		if tool.Name == "trace_node" && !slices.Contains(schema["required"].([]any), "parent_id") {
			t.Fatal("parent_id must be required")
		}
	}
	if _, err := s.CallTool(t.Context(), &mcp.CallToolParams{Name: "unknown", Arguments: map[string]any{}}); err == nil {
		t.Fatal("unknown tool must be a protocol error")
	}
	call(t, s, "trace_node", map[string]any{"session_id": demo.Session, "id": "n", "label": "feature", "kind": "feature"}, "INVALID_ARGUMENTS")
	call(t, s, "trace_start", map[string]string{"agent": "Codex", "title": "bad", "user_id": "10"}, "INVALID_ARGUMENTS")
	call(t, s, "trace_start", map[string]string{"agent": "Codex", "title": fakeToken}, "SENSITIVE_INPUT")
	for round := 0; round < 2; round++ {
		for i, raw := range demo.Events {
			var event struct {
				Type trace.EventType `json:"type"`
				ID   string          `json:"operation_id"`
				Args map[string]any  `json:"payload"`
			}
			if err := json.Unmarshal(raw, &event); err != nil {
				t.Fatal(err)
			}
			event.Args["session_id"], event.Args["operation_id"] = demo.Session, event.ID
			name := map[trace.EventType]string{
				trace.EventSessionStarted: "trace_start", trace.EventNodeAdded: "trace_node", trace.EventEdgeAdded: "trace_link",
				trace.EventNodeStatusChanged: "trace_progress", trace.EventCheckReported: "trace_check", trace.EventSessionFinished: "trace_finish",
			}[event.Type]
			data := call(t, s, name, event.Args, "SUCCESS")
			last, status := strconv.Itoa(i+1), "running"
			if round == 1 || i == 9 {
				last, status = "10", "completed"
			}
			if data["delivery"] != "committed" || data["session_id"] != demo.Session || data["operation_id"] != event.ID || data["seq"] != strconv.Itoa(i+1) || data["last_seq"] != last || data["status"] != status || data["duplicate"] != (round == 1) {
				t.Fatalf("round %d event %d: %#v", round, i+1, data)
			}
		}
	}
	mu.Lock()
	defer mu.Unlock()
	if requests != 20 || state.LastSeq != 10 || len(state.Nodes) != 6 || len(state.Edges) != 6 || len(state.Checks) != 1 || state.Checks[0].Result != trace.CheckResultNotRun {
		t.Fatal("wrong replay")
	}
}

func testRestart(t *testing.T, binary string) {
	// Shut down a real loopback listener, then reopen at the very same address.
	offline := httptest.NewServer(http.NotFoundHandler())
	offline.Close()
	setupEnv(t, offline.URL)
	s, cmd := connect(t, binary)
	first := call(t, s, "trace_start", map[string]any{"title": "恢复执行", "agent": "Codex"}, "NETWORK_ERROR")
	second := call(t, s, "trace_node", map[string]any{"session_id": first["session_id"], "id": "a", "kind": "api", "label": "test", "parent_id": "root"}, "WAITING_FOR_PREDECESSOR")
	if first["delivery"] != "queued" || second["delivery"] != "queued" {
		t.Fatal("offline reports must be queued")
	}
	if err := exec.Command(binary, "flush").Run(); err == nil {
		t.Fatal("second writer should fail")
	}
	if err := cmd.Process.Kill(); err != nil {
		t.Fatal(err)
	}
	_ = s.Close()
	out, err := exec.Command(binary, "list").Output()
	if err != nil || strings.Contains(string(out), fakeToken) || !strings.Contains(string(out), second["operation_id"].(string)) {
		t.Fatalf("list after kill: %v", err)
	}
	replay := make(chan string, 4)
	server := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/v1/users/me" {
			fmt.Fprint(w, `{"code":"SUCCESS","data":{"user_id":42}}`)
			return
		}
		body, _ := io.ReadAll(r.Body)
		event, err := trace.DecodeEvent(body)
		if err != nil || !strings.Contains(r.URL.Path, first["session_id"].(string)) {
			t.Error("corrupt replay")
			w.WriteHeader(400)
			return
		}
		replay <- string(event.OperationID)
		seq := 1
		if r.Method == "POST" {
			seq = 2
		}
		fmt.Fprintf(w, `{"code":"SUCCESS","data":{"seq":"%d","last_seq":"%d","duplicate":false,"status":"running"}}`, seq, seq)
	}))
	_ = server.Listener.Close()
	server.Listener, err = net.Listen("tcp", strings.TrimPrefix(offline.URL, "http://"))
	if err != nil {
		t.Fatal(err)
	}
	server.Start()
	defer server.Close()
	restored, _ := connect(t, binary)
	for _, event := range []map[string]any{first, second} {
		select {
		case id := <-replay:
			if id != event["operation_id"] {
				t.Fatal("ID or ordering changed")
			}
		case <-time.After(8 * time.Second):
			t.Fatal("automatic recovery timed out")
		}
	}
	// A request reaching the server is not yet a receipt. Wait until both
	// acknowledgements have been processed before closing the adapter.
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		out, err = exec.Command(binary, "list").Output()
		if err == nil && strings.TrimSpace(string(out)) == "[]" {
			break
		}
		time.Sleep(25 * time.Millisecond)
	}
	_ = restored.Close()
	if err != nil || strings.TrimSpace(string(out)) != "[]" || len(replay) != 0 {
		t.Fatalf("queue remains or duplicates sent: %v %s", err, out)
	}
}
