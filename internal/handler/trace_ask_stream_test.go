package handler

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"GoServer/internal/llmclient"
	"GoServer/internal/midware"
	"GoServer/internal/security"
	"GoServer/internal/service"

	"github.com/gin-gonic/gin"
)

const streamAskBody = `{"question":"Explain this file"}`

func newAskStreamRouter(t *testing.T, f evidenceHTTPFixture, provider http.HandlerFunc) *gin.Engine {
	t.Helper()
	var client llmclient.Completer
	if provider != nil {
		upstream := httptest.NewServer(provider)
		t.Cleanup(upstream.Close)
		t.Setenv("AI_BASE_URL", upstream.URL+"/v1")
		t.Setenv("AI_MODEL", "stream-fixture")
		t.Setenv("AI_API_KEY", "private-api-key")
		cfg, err := llmclient.LoadConfig()
		if err != nil {
			t.Fatal(err)
		}
		client, err = llmclient.NewClient(cfg)
		if err != nil {
			t.Fatal(err)
		}
	}
	r := gin.New()
	h := NewTraceEvidenceHandler(service.NewTraceEvidenceService(f.graph, service.NewAskService(service.NewSourceService(f.tx), client)))
	h.RegisterRoutes(r.Group("/api/v1", midware.Timeout(12*time.Second), midware.JWTAuth(f.manager)))
	h.RegisterStream(r.Group("/api/v1", midware.JWTAuth(f.manager)))
	return r
}

func streamAskRequest(ctx context.Context, url, token, body string) *http.Request {
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, url, strings.NewReader(body))
	if err != nil {
		panic(err)
	}
	req.Header.Set("Content-Type", "application/json")
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	return req
}

func writeModelPart(w http.ResponseWriter, content string) {
	data, _ := json.Marshal(content)
	fmt.Fprintf(w, "data: {\"choices\":[{\"delta\":{\"content\":%s},\"finish_reason\":null}]}\n\n", data)
	w.(http.Flusher).Flush()
}

func finishModel(w http.ResponseWriter) {
	fmt.Fprint(w, "data: {\"choices\":[{\"delta\":{},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n")
}

func TestTraceAskStreamIncremental(t *testing.T) {
	f := evidenceHTTPSetup(t)
	continueModel := make(chan struct{})
	var calls atomic.Int32
	router := newAskStreamRouter(t, f, func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		var input struct {
			Stream   bool `json:"stream"`
			Messages []struct {
				Content string `json:"content"`
			} `json:"messages"`
		}
		if err := json.NewDecoder(r.Body).Decode(&input); err != nil || !input.Stream || len(input.Messages) != 2 {
			t.Error("bad model request")
			return
		}
		prompt := input.Messages[1].Content
		var contextData struct {
			Evidence []struct {
				ID string `json:"evidence_id"`
			} `json:"untrusted_evidence"`
		}
		if err := json.Unmarshal([]byte(prompt), &contextData); err != nil || len(contextData.Evidence) != 1 ||
			!strings.Contains(prompt, "OLD_SERVICE") || strings.Contains(prompt, "NEW_SERVICE") || strings.Contains(prompt, "UNRELATED_NEEDLE") {
			t.Error("wrong evidence in streaming prompt")
			return
		}
		w.Header().Set("Content-Type", "text/event-stream")
		writeModelPart(w, fmt.Sprintf(`{"evidence_ids":[%q],"answer":"首段\uD8`, contextData.Evidence[0].ID))
		// The client must see the first text while the provider is still blocked.
		select {
		case <-continueModel:
		case <-r.Context().Done():
			return
		case <-time.After(5 * time.Second):
			t.Error("answer was buffered until model completion")
			return
		}
		writeModelPart(w, `3D\uDCA1\n尾段"}`)
		finishModel(w)
	})
	srv := httptest.NewServer(router)
	defer srv.Close()
	ctx, cancel := context.WithTimeout(t.Context(), 8*time.Second)
	defer cancel()
	resp, err := srv.Client().Do(streamAskRequest(ctx, srv.URL+f.nodePath+"ask-service/ask/stream", f.owner, streamAskBody))
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 || !strings.HasPrefix(resp.Header.Get("Content-Type"), "text/event-stream") ||
		resp.Header.Get("X-Accel-Buffering") != "no" || !strings.Contains(resp.Header.Get("Cache-Control"), "no-store") {
		t.Fatalf("missing stream headers or HTTP status %d", resp.StatusCode)
	}
	reader := bufio.NewReader(resp.Body)
	next := func(event string) string {
		t.Helper()
		name, _ := reader.ReadString('\n')
		data, _ := reader.ReadString('\n')
		separator, _ := reader.ReadString('\n')
		if name != "event: "+event+"\n" || !strings.HasPrefix(data, "data: ") || separator != "\n" {
			t.Fatalf("missing %s frame", event)
		}
		return strings.TrimSpace(strings.TrimPrefix(data, "data: "))
	}
	if next("delta") != `{"text":"首段"}` {
		t.Fatal("first draft leaked protocol fields or incomplete Unicode")
	}
	close(continueModel)
	if next("delta") != `{"text":"💡\n尾段"}` {
		t.Fatal("incorrectly decoded split surrogate pair")
	}
	var done struct {
		Code string `json:"code"`
		Data struct {
			service.Answer
			ImportJobID uint64 `json:"import_job_id,string"`
			RevisionSHA string `json:"revision_sha"`
		} `json:"data"`
	}
	if err := json.Unmarshal([]byte(next("done")), &done); err != nil || done.Code != "SUCCESS" || done.Data.Answer.Answer != "首段💡\n尾段" ||
		done.Data.ImportJobID != f.first.ID || done.Data.RevisionSHA != f.first.RevisionSHA || len(done.Data.Citations) != 1 ||
		done.Data.Citations[0].Path != evidenceServicePath || calls.Load() != 1 {
		t.Fatalf("invalid grounded final response, err=%v, calls=%d", err, calls.Load())
	}
	if _, err := reader.ReadByte(); err != io.EOF {
		t.Fatal("stream continued after done")
	}
}

func TestTraceAskStreamPreflight(t *testing.T) {
	f := evidenceHTTPSetup(t)
	var calls atomic.Int32
	upstream := func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		http.Error(w, "private-body", http.StatusTooManyRequests)
	}
	for _, tc := range []struct {
		name, node, token, body string
		status                  int
		code                    string
		provider                http.HandlerFunc
	}{
		{"anonymous", "ask-service", "", streamAskBody, 401, "MISSING_TOKEN", upstream},
		{"foreign", "ask-service", f.other, streamAskBody, 404, "NOT_FOUND", upstream},
		{"unknown", "absent", f.owner, streamAskBody, 404, "NOT_FOUND", upstream},
		{"invalid", "ask-service", f.owner, `{"question":"q","import_job_id":42}`, 400, "INVALID_ARGUMENT", upstream},
		{"blank", "ask-service", f.owner, `{"question":" "}`, 400, "INVALID_ARGUMENT", upstream},
		{"oversized", "ask-service", f.owner, strings.Repeat(" ", askRequestByteLimit+1), 413, "REQUEST_TOO_LARGE", upstream},
		{"disabled", "ask-service", f.owner, streamAskBody, 503, "AI_DISABLED", nil},
		{"empty", "root", f.owner, streamAskBody, 200, "INSUFFICIENT_EVIDENCE", upstream},
		{"upstream", "ask-service", f.owner, streamAskBody, 502, "MODEL_UPSTREAM_ERROR", upstream},
	} {
		t.Run(tc.name, func(t *testing.T) {
			calls.Store(0)
			router := newAskStreamRouter(t, f, tc.provider)
			rec := httptest.NewRecorder()
			router.ServeHTTP(rec, streamAskRequest(t.Context(), f.nodePath+tc.node+"/ask/stream", tc.token, tc.body))
			body := rec.Body.String()
			wantCalls := int32(0)
			if tc.name == "upstream" {
				wantCalls = 1
			}
			if rec.Code != tc.status || !strings.Contains(body, tc.code) || calls.Load() != wantCalls || strings.Contains(body, "private-body") {
				t.Fatalf("status=%d calls=%d expected %s", rec.Code, calls.Load(), tc.code)
			}
			if tc.status == 200 {
				if !strings.HasPrefix(body, "event: done\ndata: ") || strings.Contains(body, "event: delta") || !strings.Contains(body, `"citations":[]`) {
					t.Fatal("missing empty terminal answer")
				}
			} else if !strings.HasPrefix(rec.Header().Get("Content-Type"), "application/json") {
				t.Fatal("preflight failure sent as SSE")
			}
		})
	}
}

func TestTraceAskStreamBadReferences(t *testing.T) {
	f := evidenceHTTPSetup(t)
	for _, tc := range []struct{ name, code string }{
		{"forged", "MODEL_INVALID_EVIDENCE"},
		{"truncated", "MODEL_INVALID_RESPONSE"},
		{"provider", "MODEL_UPSTREAM_ERROR"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			router := newAskStreamRouter(t, f, func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Type", "text/event-stream")
				writeModelPart(w, `{"answer":"draft","evidence_ids":["forged-id"]}`)
				switch tc.name {
				case "forged":
					finishModel(w)
				case "provider":
					fmt.Fprint(w, "data: {\"error\":{\"message\":\"private-body\"}}\n\n")
				}
			})
			rec := httptest.NewRecorder()
			router.ServeHTTP(rec, streamAskRequest(t.Context(), f.nodePath+"ask-service/ask/stream", f.owner, streamAskBody))
			body := rec.Body.String()
			if !strings.HasPrefix(body, "event: delta\ndata: {\"text\":\"draft\"}\n\nevent: error\ndata: ") ||
				!strings.Contains(body, tc.code) || strings.Contains(body, "event: done") {
				t.Fatal("expected a provisional draft and terminal error only")
			}
			for _, sensitive := range []string{"private-body", "private-api-key", "forged-id", "evidence_ids", "OLD_SERVICE", f.owner} {
				if strings.Contains(body, sensitive) {
					t.Fatal("untrusted or sensitive data escaped into a frame")
				}
			}
		})
	}
}

func TestTraceAskStreamDisconnect(t *testing.T) {
	f := evidenceHTTPSetup(t)
	canceled := make(chan struct{})
	router := newAskStreamRouter(t, f, func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.Copy(io.Discard, r.Body)
		w.Header().Set("Content-Type", "text/event-stream")
		writeModelPart(w, `{"answer":"partial`)
		select {
		case <-r.Context().Done():
			close(canceled)
		case <-time.After(5 * time.Second):
			t.Error("model continued after downstream disconnect")
		}
	})
	srv := httptest.NewServer(router)
	defer srv.Close()
	resp, err := srv.Client().Do(streamAskRequest(t.Context(), srv.URL+f.nodePath+"ask-service/ask/stream", f.owner, streamAskBody))
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	select {
	case <-canceled:
	case <-time.After(6 * time.Second):
		t.Fatal("provider did not observe cancellation")
	}
}

func TestTraceAskStreamExpiry(t *testing.T) {
	f := evidenceHTTPSetup(t)
	manager, err := security.NewJWTManager(strings.Repeat("e", 32), 2*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	f.manager = manager
	router := newAskStreamRouter(t, f, func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.Copy(io.Discard, r.Body)
		w.Header().Set("Content-Type", "text/event-stream")
		writeModelPart(w, `{"answer":"draft`)
		select {
		case <-r.Context().Done():
		case <-time.After(5 * time.Second):
			t.Error("upstream survived JWT expiry")
		}
	})
	token, err := manager.Generate(f.scope.UserID)
	if err != nil {
		t.Fatal(err)
	}
	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, streamAskRequest(t.Context(), f.nodePath+"ask-service/ask/stream", token, streamAskBody))
	body := rec.Body.String()
	if !strings.Contains(body, "event: delta") || !strings.Contains(body, "event: error") || !strings.Contains(body, "INVALID_TOKEN") || strings.Contains(body, "event: done") {
		t.Fatal("token expiry did not terminate draft with an authentication error")
	}
}

func TestTraceAskStreamJSONFallback(t *testing.T) {
	f := evidenceHTTPSetup(t)
	long := os.Getenv("TRACE_STREAM_IDLE_TEST") == "1"
	var calls atomic.Int32
	router := newAskStreamRouter(t, f, func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		var req struct {
			Messages []struct {
				Content string `json:"content"`
			} `json:"messages"`
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil || len(req.Messages) != 2 {
			t.Error("invalid prompt")
			return
		}
		output, err := fixtureAnswer(req.Messages[1].Content)
		if err != nil {
			t.Error(err)
			return
		}
		if long {
			// Exercise the heartbeat as well as both the usual 8s client
			// and 12s middleware timeout boundaries.
			select {
			case <-r.Context().Done():
				t.Error("premature cancellation")
				return
			case <-time.After(13 * time.Second):
			}
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(gin.H{"choices": []gin.H{{"finish_reason": "stop", "message": gin.H{"content": output}}}})
	})
	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, streamAskRequest(t.Context(), f.nodePath+"ask-service/ask/stream", f.owner, streamAskBody))
	body := rec.Body.String()
	if calls.Load() != 1 || !strings.Contains(body, "event: done") || !strings.Contains(body, "grounded answer") || strings.Contains(body, "event: delta") {
		t.Fatal("JSON provider was retried or did not deliver one grounded result")
	}
	if long && !strings.HasPrefix(body, ": heartbeat\n\n") {
		t.Fatal("missing heartbeat during idle period")
	}
}
