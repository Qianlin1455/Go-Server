package handler

import (
	"bytes"
	"encoding/json"
	"log/slog"
	"net/http/httptest"
	"strings"
	"testing"

	"GoServer/internal/midware"
	"GoServer/internal/service"
	"github.com/gin-gonic/gin"
)

func TestTraceRequestLog(t *testing.T) {
	var out bytes.Buffer
	log := slog.New(slog.NewJSONHandler(&out, nil))
	r := gin.New()
	r.Use(midware.RequestID(), RequestLog(log))
	r.POST("/api/v1"+traceBase+"/:sid/nodes/:nid/ask", func(c *gin.Context) {
		switch c.Query("attempt") {
		case "1":
			c.Set("trace_commit_failed", true)
			traceError(c, service.ErrTraceOperationConflict)
		default:
			c.Set("trace_duplicate", true)
			c.Set("trace_seq", uint64(7))
			traceOK(c, gin.H{"question": "secret-body"})
		}
	})
	const sid = "00000000-0000-4000-a000-aaaaaaaaaaaa"
	for _, attempt := range []string{"1", "2"} {
		req := httptest.NewRequest("POST", "/api/v1/projects/1/trace-sessions/"+sid+"/nodes/secret-name/ask?attempt="+attempt+"&secret-query=1", strings.NewReader("secret-body"))
		req.Header.Set("Authorization", "Bearer secret-auth")
		req.Header.Set("X-Request-ID", "case-17")
		r.ServeHTTP(httptest.NewRecorder(), req)
	}
	if strings.Contains(out.String(), "secret-") || strings.Contains(out.String(), "Bearer") {
		t.Fatal("user content in request log")
	}
	lines := strings.Split(strings.TrimSpace(out.String()), "\n")
	if len(lines) != 2 {
		t.Fatal("want two requests")
	}
	for i, l := range lines {
		var entry map[string]any
		if err := json.Unmarshal([]byte(l), &entry); err != nil {
			t.Fatal(err)
		}
		if entry["request_id"] != "case-17" || entry["session_id"] != sid || entry["commit_failures_total"] != float64(1) || entry["duplicates_total"] != float64(i) || entry["active_streams"] == nil || entry["replay_us"] == nil || entry["duration_us"] == nil {
			t.Fatal(entry)
		}
		if i == 0 && entry["code"] != "OPERATION_CONFLICT" || i == 1 && (entry["seq"] != float64(7) || entry["code"] != "SUCCESS") {
			t.Fatal(entry)
		}
	}
}
