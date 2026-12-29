package handler

import (
	"bytes"
	"encoding/json"
	"fmt"
	"log/slog"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"GoServer/internal/midware"
	"GoServer/internal/model"
	"GoServer/internal/security"
	"GoServer/internal/service"
	"GoServer/internal/trace"

	"github.com/gin-gonic/gin"
)

func TestTraceHTTP(t *testing.T) {
	db := setupMessageAPITestDB(t)
	user := createSourceTestUser(t, db, "ta")
	other := createSourceTestUser(t, db, "tb")
	project := createSourceTestProject(t, db, user.ID, "demo")
	manager, err := security.NewJWTManager(strings.Repeat("s", 32), time.Minute)
	if err != nil {
		t.Fatal(err)
	}
	owner, _ := manager.Generate(user.ID)
	foreign, _ := manager.Generate(other.ID)
	r := gin.New()
	var audit bytes.Buffer
	r.Use(midware.RequestID(), RequestLog(slog.New(slog.NewJSONHandler(&audit, nil))), midware.Timeout(12*time.Second))
	NewTraceHandler(service.NewTraceService(db)).RegisterRoutes(r.Group("/api/v1", midware.JWTAuth(manager)))
	path := fmt.Sprintf("/api/v1/projects/%d/trace-sessions", project.ID)
	const sid = "/00000000-0000-4000-8000-123456789012"
	const start = `{"v":1,"operation_id":"a","type":"session.started","payload":{"title":"A","agent":"go"}}`
	const node = `{"v":1,"operation_id":"b","type":"node.added","payload":{"id":"x","kind":"feature","label":"hi","parent_id":"root"}}`
	const end = `{"v":1,"operation_id":"c","type":"session.finished","payload":{"outcome":"completed","summary":"OK"}}`
	call := func(token, method, suffix, body string, want int, code string) map[string]any {
		t.Helper()
		w := httptest.NewRecorder()
		req := httptest.NewRequest(method, path+suffix, strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("X-Request-ID", "replay-test-04")
		if token != "" {
			req.Header.Set("Authorization", "Bearer "+token)
		}
		r.ServeHTTP(w, req)
		var record struct {
			ID        string `json:"request_id"`
			Code      string `json:"code"`
			Seq       uint64 `json:"seq"`
			Duplicate bool   `json:"duplicate"`
			Failed    int    `json:"commit_failures_total"`
			Replays   int    `json:"replays"`
			Replay    *int   `json:"replay_us"`
		}
		if json.Unmarshal(audit.Bytes(), &record) != nil || record.ID != "replay-test-04" || strings.Contains(audit.String(), owner) || strings.Contains(audit.String(), "operation_id") || strings.Contains(audit.String(), "payload") {
			t.Fatal("invalid or sensitive request log")
		}
		if code == "OPERATION_CONFLICT" && (record.Code != code || record.Failed == 0) {
			t.Fatal("missing conflict metric")
		}
		if method == "PUT" && want == 200 && (!record.Duplicate || record.Seq != 1 || record.Replays != 0) {
			t.Fatal("missing duplicate receipt")
		}
		if strings.HasSuffix(suffix, "/graph") && want == 200 && (record.Seq != 3 || record.Replays != 1 || record.Replay == nil || *record.Replay < 0) {
			t.Fatalf("invalid graph timing: seq=%d replays=%d", record.Seq, record.Replays)
		}
		audit.Reset()
		var out struct {
			Code string
			Data map[string]any
		}
		if err := json.Unmarshal(w.Body.Bytes(), &out); err != nil || out.Code != code || w.Code != want || w.Header().Get("X-Request-ID") == "" {
			t.Fatalf("%s %s: %d %s", method, suffix, w.Code, w.Body)
		}
		return out.Data
	}
	call("", "GET", sid, "", 401, "MISSING_TOKEN")
	call(owner, "PUT", "/bad", start, 400, "INVALID_ARGUMENT")
	call(owner, "PUT", sid, strings.Repeat(" ", trace.MaxEventBytes+1), 413, "EVENT_TOO_LARGE")
	for _, bad := range []string{start + start, node, strings.Replace(start, `"v":1`, `"v":1,"extra":1`, 1)} {
		call(owner, "PUT", sid, bad, 400, "INVALID_EVENT")
	}
	ack := call(owner, "PUT", sid, start, 201, "SUCCESS")
	if ack["seq"] != "1" || ack["duplicate"] != false {
		t.Fatal(ack)
	}
	for _, suffix := range []string{"", sid, sid + "/events", sid + "/graph"} {
		call(foreign, "GET", suffix, "", 404, "NOT_FOUND")
	}
	call(foreign, "PUT", sid, start, 404, "NOT_FOUND")
	call(foreign, "POST", sid+"/events", node, 404, "NOT_FOUND")
	call(owner, "POST", sid+"/events", start, 400, "INVALID_EVENT")
	call(owner, "POST", sid+"/events", strings.Replace(node, "root", "missing", 1), 409, "INVALID_REFERENCE")
	call(owner, "POST", sid+"/events", node, 200, "SUCCESS")
	call(owner, "POST", sid+"/events", strings.Replace(node, `"b"`, `"d"`, 1), 409, "NODE_CONFLICT")
	call(owner, "POST", sid+"/events", end, 200, "SUCCESS")
	retry := call(owner, "PUT", sid, strings.Replace(start, `"title":"A","agent":"go"`, `"agent":"go", "title":"A"`, 1), 200, "SUCCESS")
	if retry["seq"] != "1" || retry["last_seq"] != "3" || retry["duplicate"] != true {
		t.Fatal(retry)
	}
	call(owner, "POST", sid+"/events", strings.Replace(node, "hi", "different", 1), 409, "OPERATION_CONFLICT")
	call(owner, "POST", sid+"/events", strings.Replace(node, `"b"`, `"d"`, 1), 409, "SESSION_CLOSED")
	if call(owner, "GET", sid, "", 200, "SUCCESS")["last_seq"] != "3" {
		t.Fatal("last_seq")
	}
	page := call(owner, "GET", sid+"/events?after_seq=1&limit=1", "", 200, "SUCCESS")
	if page["has_more"] != true || page["events"].([]any)[0].(map[string]any)["seq"] != "2" {
		t.Fatal(page)
	}
	g := call(owner, "GET", sid+"/graph", "", 200, "SUCCESS")
	if g["as_of_seq"] != "3" || len(g["nodes"].([]any)) != 2 || len(g["edges"].([]any)) != 1 || len(g["checks"].([]any)) != 0 {
		t.Fatal(g)
	}
	for _, q := range []string{"?cursor=bad", "?limit=101", "?limit=0", "?task_id=-1", sid + "/events?limit=201", sid + "/events?after_seq=4", sid + "/events?after_seq=1&after_seq=0"} {
		call(owner, "GET", q, "", 400, "INVALID_ARGUMENT")
	}
	call(owner, "PUT", sid[:len(sid)-1]+"3", start, 201, "SUCCESS")
	first := call(owner, "GET", "?limit=1", "", 200, "SUCCESS")
	next := call(owner, "GET", "?limit=1&cursor="+first["next_cursor"].(string), "", 200, "SUCCESS")
	if next["next_cursor"] != nil || next["sessions"].([]any)[0].(map[string]any)["id"] == first["sessions"].([]any)[0].(map[string]any)["id"] {
		t.Fatal(next)
	}
}

func TestTraceBigIDs(t *testing.T) {
	id := ^uint64(0)
	view, err := viewEvent(model.TraceEvent{Type: trace.EventSessionStarted, Payload: `{"task_id":18446744073709551615}`})
	if err != nil {
		t.Fatal(err)
	}
	for _, item := range []any{view, viewSession(model.TraceSession{TaskID: &id})} {
		data, err := json.Marshal(item)
		if err != nil || !strings.Contains(string(data), `"task_id":"18446744073709551615"`) {
			t.Fatalf("%s %v", data, err)
		}
	}
}
