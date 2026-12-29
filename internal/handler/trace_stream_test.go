package handler

import (
	"context"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"runtime"
	"strings"
	"testing"
	"time"

	"GoServer/internal/midware"
	"GoServer/internal/repository"
	"GoServer/internal/security"
	"GoServer/internal/service"
	"GoServer/internal/trace"
	"GoServer/internal/trace/tracetest"

	"github.com/gin-gonic/gin"
	driver "github.com/go-sql-driver/mysql"
	"gorm.io/driver/mysql"
	"gorm.io/gorm"
)

type streamFixture struct {
	h                 *TraceHandler
	scope             repository.TraceScope
	url, owner, other string
}

func newStreamTest(t *testing.T, n int) *streamFixture {
	t.Helper()
	cfg, err := driver.ParseDSN(os.Getenv("TEST_MYSQL_DSN"))
	if err != nil || cfg.DBName != "go_server_test" {
		t.Fatal("use isolated go_server_test")
	}
	db, err := gorm.Open(mysql.Open(cfg.FormatDSN()), &gorm.Config{TranslateError: true})
	if err != nil {
		t.Fatal(err)
	}
	pool, err := db.DB()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { pool.Close() })
	owner := createSourceTestUser(t, db, "stream")
	project := createSourceTestProject(t, db, owner.ID, "stream")
	scope := repository.TraceScope{UserID: owner.ID, ProjectID: project.ID}
	if err := db.Raw("SELECT UUID()").Row().Scan(&scope.SessionID); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		for _, item := range []struct {
			sql string
			id  any
		}{
			{"DELETE FROM trace_events WHERE session_id=?", scope.SessionID},
			{"DELETE FROM trace_sessions WHERE id=?", scope.SessionID},
			{"DELETE FROM projects WHERE id=?", scope.ProjectID},
			{"DELETE FROM users WHERE id=?", scope.UserID},
		} {
			if err := db.Exec(item.sql, item.id).Error; err != nil {
				t.Error(err)
			}
		}
	})
	svc := service.NewTraceService(db)
	events := tracetest.History(max(2, n))[:n]
	err = repository.Transaction(t.Context(), db, func(tx *gorm.DB) error {
		if err := repository.CreateTraceSession(t.Context(), tx, scope, events[0].Payload.(trace.SessionStarted)); err != nil {
			return err
		}
		for i, e := range events {
			status := trace.SessionStatusRunning
			if e.Type == trace.EventSessionFinished {
				status = trace.SessionStatusCompleted
			}
			if err := repository.AppendTraceEvent(t.Context(), tx, scope, uint64(i+1), e, status); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	manager, err := security.NewJWTManager(strings.Repeat("s", 32), 2*time.Minute)
	if err != nil {
		t.Fatal(err)
	}
	token, _ := manager.Generate(owner.ID)
	foreign, _ := manager.Generate(owner.ID + 1)
	h := NewTraceHandler(svc)
	r := gin.New()
	r.Use(midware.RequestID())
	h.RegisterStream(r.Group("/api/v1", midware.JWTAuth(manager)))
	srv := httptest.NewServer(r)
	t.Cleanup(srv.Close)
	return &streamFixture{h: h, scope: scope, owner: token, other: foreign, url: fmt.Sprintf("%s/api/v1/projects/%d/trace-sessions/%s/stream?after_seq=", srv.URL, scope.ProjectID, scope.SessionID)}
}

func (f *streamFixture) open(t *testing.T, token, after string, status int) io.ReadCloser {
	t.Helper()
	req, err := http.NewRequestWithContext(t.Context(), "GET", f.url+after, nil)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Authorization", "Bearer "+token)
	c := http.Client{Timeout: 45 * time.Second, Transport: &http.Transport{DisableKeepAlives: true}}
	res, err := c.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { res.Body.Close() })
	if res.StatusCode != status || strings.HasPrefix(res.Header.Get("Content-Type"), "text/event-stream") != (status == 200) {
		t.Fatalf("HTTP %d %s", res.StatusCode, res.Header.Get("Content-Type"))
	}
	return res.Body
}

func (f *streamFixture) drained(t *testing.T) {
	t.Helper()
	until := time.Now().Add(2 * time.Second)
	for time.Now().Before(until) {
		f.h.signals.mu.Lock()
		n := len(f.h.signals.sessions)
		f.h.signals.mu.Unlock()
		if n == 0 {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal("subscription leaked")
}

func TestTraceStreamCatchUp(t *testing.T) {
	f := newStreamTest(t, 206)
	f.open(t, "invalid", "0", 401).Close()
	f.open(t, f.other, "0", 404).Close()
	f.open(t, f.owner, "-1", 400).Close()
	f.open(t, f.owner, "207", 400).Close()
	f.open(t, f.owner, "206", 204).Close()
	data, err := io.ReadAll(f.open(t, f.owner, "4", 200))
	if err != nil {
		t.Fatal(err)
	}
	frames := strings.Split(strings.TrimSpace(string(data)), "\n\n")
	if len(frames) != 203 {
		t.Fatal(len(frames))
	}
	for i, frame := range frames[1:] {
		if !strings.HasPrefix(frame, fmt.Sprintf("id: %d\nevent: trace\ndata: ", 5+i)) || !strings.Contains(frame, fmt.Sprintf(`"seq":"%d"`, 5+i)) {
			t.Fatalf("missing %d", 5+i)
		}
	}
	f.drained(t)
}

func TestTraceStreamIdleAndMissedWake(t *testing.T) {
	f := newStreamTest(t, 1)
	baseline := runtime.NumGoroutine()
	slow := f.open(t, f.owner, "1", 200)
	active := f.open(t, f.owner, "1", 200)
	long := os.Getenv("TRACE_STREAM_IDLE_TEST") == "1"
	if long {
		time.Sleep(31 * time.Second)
	}
	// Simulate a commit by another process, which cannot wake this handler.
	if _, err := f.h.svc.Record(t.Context(), f.scope, tracetest.History(2)[1]); err != nil {
		t.Fatal(err)
	}
	data, err := io.ReadAll(active)
	if err != nil || strings.Count(string(data), "id: 2\n") != 1 || long && strings.Count(string(data), ": heartbeat") < 3 {
		t.Fatalf("stream %q %v", data, err)
	}
	active.Close()
	slow.Close()
	f.drained(t)
	if long {
		until := time.Now().Add(2 * time.Second)
		for runtime.NumGoroutine() > baseline && time.Now().Before(until) {
			time.Sleep(20 * time.Millisecond)
		}
		if runtime.NumGoroutine() > baseline+2 {
			t.Errorf("goroutine count did not settle")
		}
	}
	t.Logf("goroutines before=%d after=%d subscriptions=0 heartbeats=%d", baseline, runtime.NumGoroutine(), strings.Count(string(data), ": heartbeat"))
}

func TestTraceStreamExpiryAndDisconnect(t *testing.T) {
	f := newStreamTest(t, 1)
	f.open(t, f.owner, "1", 200).Close()
	f.drained(t)
	short, _ := security.NewJWTManager(strings.Repeat("s", 32), 2*time.Second)
	token, _ := short.Generate(f.scope.UserID)
	start := time.Now()
	body, err := io.ReadAll(f.open(t, token, "1", 200))
	if err != nil || time.Since(start) > 4*time.Second || string(body) != ": connected\n\n" {
		t.Fatalf("expiry: %q %v", body, err)
	}
	f.drained(t)
}

func TestTraceStreamSlowConsumer(t *testing.T) {
	s := new(traceSignals)
	slow, stop := s.subscribe("one")
	defer stop()
	fast, leave := s.subscribe("one")
	defer leave()
	done := make(chan struct{})
	go func() {
		for range 1000 {
			s.wake("one")
			<-fast
		}
		close(done)
	}()
	select {
	case <-done:
		if len(slow) != 1 {
			t.Fatal("missing coalesced notification")
		}
	case <-time.After(2 * time.Second):
		t.Fatal("slow subscriber blocked delivery")
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if traceFrame(ctx, httptest.NewRecorder(), []byte(": late\n\n")) {
		t.Fatal("write after cancel")
	}
}
