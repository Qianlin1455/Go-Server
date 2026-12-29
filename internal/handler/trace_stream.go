package handler

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"sync"
	"time"

	"GoServer/internal/midware"
	"GoServer/internal/repository"
	"GoServer/internal/trace"
	"github.com/gin-gonic/gin"
)

// A wake-up carries no data. One buffered signal suffices even for a burst,
// because every consumer catches up from its own last successful sequence.
type traceSignals struct {
	mu       sync.Mutex
	sessions map[string]map[chan struct{}]struct{}
}

func (s *traceSignals) subscribe(id string) (<-chan struct{}, func()) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.sessions == nil {
		s.sessions = make(map[string]map[chan struct{}]struct{})
	}
	if s.sessions[id] == nil {
		s.sessions[id] = make(map[chan struct{}]struct{})
	}
	ch := make(chan struct{}, 1)
	s.sessions[id][ch] = struct{}{}
	return ch, func() {
		s.mu.Lock()
		defer s.mu.Unlock()
		delete(s.sessions[id], ch)
		if len(s.sessions[id]) == 0 {
			delete(s.sessions, id)
		}
	}
}
func (s *traceSignals) wake(id string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for ch := range s.sessions[id] {
		select {
		case ch <- struct{}{}:
		default:
		}
	}
}

func (h *TraceHandler) RegisterStream(private *gin.RouterGroup) {
	private.GET(traceBase+"/:sid/stream", h.stream)
}

func (h *TraceHandler) stream(c *gin.Context) {
	scope, ok := traceScope(c)
	if !ok {
		return
	}
	q, ok := traceQuery(c, "after_seq")
	if !ok {
		return
	}
	after, err := traceUint(q, "after_seq", 0)
	if err != nil {
		traceError(c, repository.ErrInvalidPagination)
		return
	}
	expiry := midware.TokenExpiry(c.Request.Context())
	if !expiry.After(time.Now()) {
		traceFailure(c, 401, "INVALID_TOKEN", "请重新登录")
		return
	}
	ctx, cancel := context.WithDeadline(c.Request.Context(), expiry)
	defer cancel()
	read := func() (*repository.TraceEventPage, trace.SessionStatus, error) {
		readCtx, stop := context.WithTimeout(ctx, 5*time.Second)
		defer stop()
		return h.svc.Events(readCtx, scope, after, 100)
	}
	// Register before the first read so a concurrent commit cannot slip
	// between the initial snapshot and the subscription.
	wake, leave := h.signals.subscribe(scope.SessionID)
	defer leave()
	page, status, err := read()
	if err != nil {
		traceError(c, err)
		return
	}
	if len(page.Events) == 0 && status != trace.SessionStatusRunning {
		c.Status(http.StatusNoContent)
		return
	}
	c.Header("Content-Type", "text/event-stream; charset=utf-8")
	activeStreams.Add(1)
	defer activeStreams.Add(-1)
	c.Header("X-Accel-Buffering", "no")
	if !traceFrame(ctx, c.Writer, []byte(": connected\n\n")) {
		return
	}
	heartbeat := time.NewTicker(10 * time.Second)
	poll := time.NewTicker(2 * time.Second)
	defer heartbeat.Stop()
	defer poll.Stop()
	for {
		for _, row := range page.Events {
			view, err := viewEvent(row)
			if err != nil {
				return
			}
			data, err := json.Marshal(view)
			if err != nil {
				return
			}
			frame := fmt.Appendf(nil, "id: %d\nevent: trace\ndata: %s\n\n", row.Seq, data)
			if !traceFrame(ctx, c.Writer, frame) {
				return
			}
			after = row.Seq
			c.Set("trace_seq", after)
		}
		if !page.HasMore {
			if status != trace.SessionStatusRunning {
				return
			}
			select {
			case <-ctx.Done():
				return
			case <-heartbeat.C:
				if !traceFrame(ctx, c.Writer, []byte(": heartbeat\n\n")) {
					return
				}
			case <-wake:
			case <-poll.C:
			}
		}
		page, status, err = read()
		if err != nil {
			return
		} // headers already sent; let the client reconnect
	}
}

// Bound one network write, not the lifetime of the stream. Avoid leaving an
// expired write deadline on a connection returned to the HTTP server.
func traceFrame(ctx context.Context, w http.ResponseWriter, data []byte) bool {
	if ctx.Err() != nil {
		return false
	}
	ctl := http.NewResponseController(w)
	deadline := time.Now().Add(5 * time.Second)
	if end, ok := ctx.Deadline(); ok && end.Before(deadline) {
		deadline = end
	}
	if err := ctl.SetWriteDeadline(deadline); err == nil {
		defer ctl.SetWriteDeadline(time.Time{})
	} else if !errors.Is(err, http.ErrNotSupported) {
		return false
	}
	n, err := w.Write(data)
	return err == nil && n == len(data) && ctl.Flush() == nil
}
