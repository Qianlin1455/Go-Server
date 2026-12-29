package tracemcp

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func testConfig(t *testing.T, handle http.HandlerFunc) config {
	t.Helper()
	server := httptest.NewServer(handle)
	t.Cleanup(server.Close)
	setupEnv(t, server.URL)
	c, err := configuration(false)
	if err != nil {
		t.Fatal(err)
	}
	return c
}

func openQueue(t *testing.T, c config) *queue {
	t.Helper()
	s, err := openStore(c, false)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(s.close)
	return &queue{store: s, api: newAPI(c)}
}

func makeOperation(t *testing.T, name, args string) operation {
	t.Helper()
	for _, tool := range tools {
		if tool.name != name {
			continue
		}
		op, code := tool.parse([]byte(args), fakeToken)
		if code != "" {
			t.Fatalf("cannot prepare %s: %s", name, code)
		}
		return op
	}
	t.Fatalf("unknown %s", name)
	return operation{}
}

func start(t *testing.T) operation {
	t.Helper()
	return makeOperation(t, "trace_start", `{"title":"只读调查","agent":"Codex"}`)
}

func node(t *testing.T, sid, id string) operation {
	t.Helper()
	return makeOperation(t, "trace_node", fmt.Sprintf(`{"session_id":%q,"id":%q,"kind":"api","label":"核对接口","parent_id":"root"}`, sid, id))
}

func me(w http.ResponseWriter, r *http.Request) bool {
	if r.URL.Path != "/api/v1/users/me" {
		return false
	}
	fmt.Fprint(w, `{"code":"SUCCESS","data":{"user_id":42}}`)
	return true
}

func acknowledge(w http.ResponseWriter, seq int, duplicate bool) {
	fmt.Fprintf(w, `{"code":"SUCCESS","data":{"seq":"%d","last_seq":"%d","duplicate":%t,"status":"running"}}`, seq, seq, duplicate)
}

func TestAuthAndTargetIsolation(t *testing.T) {
	var reads, writes atomic.Int32
	c := testConfig(t, func(w http.ResponseWriter, r *http.Request) {
		token := r.Header.Get("Authorization")
		if r.URL.Path == "/api/v1/users/me" {
			reads.Add(1)
			if token == "Bearer swapped" {
				fmt.Fprint(w, `{"code":"SUCCESS","data":{"user_id":43}}`)
				return
			}
			me(w, r)
			return
		}
		writes.Add(1)
		switch token {
		case "Bearer " + fakeToken:
			w.WriteHeader(401)
		case "Bearer refreshed":
			if r.Method == "PUT" {
				acknowledge(w, 1, false)
			} else {
				acknowledge(w, 2, false)
			}
		default:
			t.Error("cross-account write")
			w.WriteHeader(500)
		}
	})
	op := start(t)
	q := openQueue(t, c)
	r := q.submit(t.Context(), op)
	if r.Code != "AUTH_REQUIRED" || r.Delivery != "queued" || r.Message == "" {
		t.Fatal(r)
	}
	if got := q.submit(t.Context(), node(t, op.Session, "next")); got.Code != "AUTH_REQUIRED" {
		t.Fatal(got)
	}
	q.drain(t.Context(), true)
	if writes.Load() != 1 || reads.Load() != 1 || len(q.pending) != 2 {
		t.Fatal("401 failed to pause queue")
	}
	q.close()
	for _, target := range []target{
		{URL: c.URL, User: "43", Project: c.Project},
		{URL: c.URL, User: c.User, Project: "8"},
		{URL: "http://127.0.0.1:1", User: c.User, Project: c.Project},
	} {
		changed := c
		changed.target = target
		other := openQueue(t, changed)
		if len(other.pending) != 0 || other.dir == q.dir {
			t.Fatal("different target inherited records")
		}
	}
	c.token = "swapped"
	swapped := openQueue(t, c)
	swapped.drain(t.Context(), false)
	if swapped.paused != "ACCOUNT_MISMATCH" || len(swapped.pending) != 2 || writes.Load() != 1 {
		t.Fatal("wrong account sent pending events")
	}
	swapped.close()
	c.token = "refreshed"
	refreshed := openQueue(t, c)
	refreshed.drain(t.Context(), false)
	if len(refreshed.pending) != 0 || writes.Load() != 3 || reads.Load() != 3 {
		t.Fatal("original account did not recover")
	}
}

func TestTransientFailureAndLostReceipt(t *testing.T) {
	op := start(t)
	var writes atomic.Int32
	c := testConfig(t, func(w http.ResponseWriter, r *http.Request) {
		if me(w, r) {
			return
		}
		body, _ := io.ReadAll(r.Body)
		if !bytes.Equal(body, op.Body) {
			t.Error("operation changed on retry")
		}
		switch writes.Add(1) {
		case 1:
			w.WriteHeader(503)
		case 2:
			w.WriteHeader(504)
		case 3:
			fmt.Fprint(w, `{"code":"SUCCESS","data":{"seq":"1","status":"running","duplicate":false}}`)
		case 4:
			// Simulate commit followed by a lost HTTP response.
			conn, _, err := w.(http.Hijacker).Hijack()
			if err != nil {
				t.Error(err)
				return
			}
			_ = conn.Close()
		case 5:
			acknowledge(w, 1, true)
		default:
			t.Error("unexpected retry")
		}
	})
	q := openQueue(t, c)
	if r := q.submit(t.Context(), op); r.Code != "HTTP_503" || r.Delivery != "queued" {
		t.Fatal(r)
	}
	if len(q.pending) != 1 || !q.pending[0].RetryAt.After(time.Now()) {
		t.Fatal("missing backoff")
	}
	q.drain(t.Context(), false)
	if writes.Load() != 1 {
		t.Fatal("backoff ignored")
	}
	for _, code := range []string{"HTTP_504", "INVALID_RECEIPT", "NETWORK_ERROR"} {
		q.drain(t.Context(), true)
		if len(q.pending) != 1 || q.pending[0].Code != code || q.pending[0].Blocked {
			t.Fatalf("expected retryable %s", code)
		}
	}
	q.close()
	reopened := openQueue(t, c)
	reopened.drain(t.Context(), true)
	if writes.Load() != 5 || len(reopened.pending) != 0 {
		t.Fatal("duplicate receipt did not resolve pending event")
	}
}

func TestRateLimitSurvivesRestart(t *testing.T) {
	var writes atomic.Int32
	c := testConfig(t, func(w http.ResponseWriter, r *http.Request) {
		if me(w, r) {
			return
		}
		if writes.Add(1) == 1 {
			w.Header().Set("Retry-After", "120")
			w.WriteHeader(429)
			return
		}
		acknowledge(w, 1, false)
	})
	q := openQueue(t, c)
	before := time.Now()
	if r := q.submit(t.Context(), start(t)); r.Code != "RATE_LIMITED" {
		t.Fatal(r)
	}
	q.close()
	q = openQueue(t, c)
	q.drain(t.Context(), true)
	if writes.Load() != 1 || len(q.pending) != 1 || q.pending[0].RetryAt.Before(before.Add(120*time.Second)) {
		t.Fatal("rate limit bypassed")
	}
	q.pending[0].RetryAt = before
	q.drain(t.Context(), false)
	if writes.Load() != 2 || len(q.pending) != 0 {
		t.Fatal("retry after deadline failed")
	}
	now := time.Now().UTC().Truncate(time.Second)
	if retryAfter(now.Add(time.Minute).Format(http.TimeFormat), now) != time.Minute || retryAfter("bogus", now) != 0 {
		t.Fatal("Retry-After date parsing")
	}
	for attempt := uint32(1); attempt <= 15; attempt++ {
		delay := backoff(attempt)
		ceiling := time.Second << min(attempt, 6)
		if delay < ceiling/2 || delay >= ceiling {
			t.Fatal("backoff outside expected range")
		}
	}
}

func TestConflictPausesOneSession(t *testing.T) {
	var writes atomic.Int32
	c := testConfig(t, func(w http.ResponseWriter, r *http.Request) {
		if me(w, r) {
			return
		}
		switch writes.Add(1) {
		case 1:
			w.WriteHeader(409)
			fmt.Fprint(w, `{"code":"INVALID_REFERENCE","message":"response content should not reach tools"}`)
		case 2:
			acknowledge(w, 1, false)
		case 3:
			acknowledge(w, 2, false)
		case 4:
			acknowledge(w, 3, false)
		default:
			t.Error("unexpected write")
		}
	})
	q := openQueue(t, c)
	first := node(t, start(t).Session, "first")
	second := node(t, first.Session, "second")
	if got := q.submit(t.Context(), first); got.Code != "INVALID_REFERENCE" || got.Delivery != "queued" || strings.Contains(got.Message, "response content") {
		t.Fatal(got)
	}
	q.submit(t.Context(), second)
	if got := q.submit(t.Context(), first); got.Code != "INVALID_REFERENCE" || len(q.pending) != 2 {
		t.Fatal("duplicate inserted")
	}
	changed := first
	changed.Body = bytes.ReplaceAll(first.Body, []byte("first"), []byte("changed"))
	if got := q.submit(t.Context(), changed); got.Code != "OPERATION_CONFLICT" || got.Delivery != "rejected" {
		t.Fatal("same ID changed pending operation")
	}
	if got := q.submit(t.Context(), start(t)); got.Delivery != "committed" {
		t.Fatal("unrelated session blocked")
	}
	q.close()
	q = openQueue(t, c)
	q.drain(t.Context(), false)
	if len(q.pending) != 2 || writes.Load() != 2 || q.pending[0].Operation.ID != first.ID || q.pending[1].Operation.ID != second.ID {
		t.Fatal("blocked order lost")
	}
	q.drain(t.Context(), true)
	if writes.Load() != 4 || len(q.pending) != 0 {
		t.Fatal("manual retry did not resume dependency chain")
	}
}

func TestConcurrentAcceptance(t *testing.T) {
	entered := make(chan struct{})
	release := make(chan struct{})
	var once sync.Once
	unblock := func() { once.Do(func() { close(release) }) }
	var mu sync.Mutex
	var sent []string
	c := testConfig(t, func(w http.ResponseWriter, r *http.Request) {
		if me(w, r) {
			return
		}
		var event struct {
			ID string `json:"operation_id"`
		}
		_ = json.NewDecoder(r.Body).Decode(&event)
		mu.Lock()
		sent = append(sent, event.ID)
		seq := len(sent)
		mu.Unlock()
		if seq == 1 {
			close(entered)
			<-release
		}
		acknowledge(w, seq, false)
	})
	defer unblock()
	q := openQueue(t, c)
	first := start(t)
	done := make(chan result, 1)
	go func() { done <- q.submit(t.Context(), first) }()
	select {
	case <-entered:
	case <-time.After(3 * time.Second):
		t.Fatal("no initial request")
	}
	var wg sync.WaitGroup
	for i := range 24 {
		op := node(t, first.Session, fmt.Sprint(i))
		wg.Go(func() {
			if r := q.submit(t.Context(), op); r.Code != "WAITING_FOR_PREDECESSOR" {
				t.Error(r)
			}
		})
	}
	wg.Wait()
	q.mu.Lock()
	var accepted []string
	for _, item := range q.pending {
		accepted = append(accepted, item.Operation.ID)
	}
	q.mu.Unlock()
	unblock()
	if r := <-done; r.Delivery != "committed" {
		t.Fatal(r)
	}
	q.drain(t.Context(), false)
	mu.Lock()
	defer mu.Unlock()
	if !slices.Equal(sent, accepted) || len(sent) != 25 || len(q.pending) != 0 {
		t.Fatalf("ordered %d/%d", len(sent), len(accepted))
	}
}

func TestStorageFailures(t *testing.T) {
	c := testConfig(t, func(w http.ResponseWriter, r *http.Request) { t.Error("HTTP before persistence") })
	q := openQueue(t, c)
	op := start(t)
	q.pending = make([]*record, capacity)
	for i := range q.pending {
		q.pending[i] = &record{}
	}
	if r := q.submit(t.Context(), op); r.Code != "QUEUE_FULL" || r.Delivery != "rejected" {
		t.Fatal(r)
	}
	q.pending = nil
	q.dir = filepath.Join(q.dir, "missing")
	if r := q.submit(t.Context(), op); r.Code != "QUEUE_IO" || len(q.pending) != 0 {
		t.Fatal(r)
	}
}

func TestCorruptRecordAndLock(t *testing.T) {
	c := testConfig(t, func(w http.ResponseWriter, r *http.Request) { t.Error("unexpected HTTP") })
	q := openQueue(t, c)
	if second, err := openStore(c, false); err == nil {
		second.close()
		t.Fatal("accepted a second writer")
	}
	op := start(t)
	q.paused = "AUTH_REQUIRED"
	if r := q.submit(t.Context(), op); r.Delivery != "queued" {
		t.Fatal(r)
	}
	path := filepath.Join(q.dir, q.pending[0].name)
	b, err := os.ReadFile(path)
	if err != nil || bytes.Contains(b, []byte(fakeToken)) || bytes.Contains(b, []byte("Authorization")) {
		t.Fatal("unsafe queue contents")
	}
	q.close()
	tmp := filepath.Join(q.dir, ".tmp-interrupted")
	if err := os.WriteFile(tmp, []byte("partial"), 0600); err != nil {
		t.Fatal(err)
	}
	restored := openQueue(t, c)
	if _, err := os.Stat(tmp); !os.IsNotExist(err) || len(restored.pending) != 1 {
		t.Fatal("partial record was not ignored")
	}
	restored.close()
	for _, invalid := range [][]byte{b[:len(b)/2], bytes.Replace(b, []byte(`"project_id":"7"`), []byte(`"project_id":"9"`), 1)} {
		if err := os.WriteFile(path, invalid, 0600); err != nil {
			t.Fatal(err)
		}
		if broken, err := openStore(c, false); err == nil {
			broken.close()
			t.Fatal("accepted corrupt record")
		}
	}
}
