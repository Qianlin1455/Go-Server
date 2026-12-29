package handler

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"time"

	"GoServer/internal/midware"
	"GoServer/internal/service"

	"github.com/gin-gonic/gin"
)

// This authenticated group bypasses the ordinary 12s request timeout. The
// Trace event-feed switch is independent of this user-initiated model request.
func (h *TraceEvidenceHandler) RegisterStream(private *gin.RouterGroup) {
	private.POST(traceBase+"/:sid/nodes/:nid/ask/stream", h.AskStream)
}

func (h *TraceEvidenceHandler) AskStream(c *gin.Context) {
	request := c.Request.Context()
	expiry := midware.TokenExpiry(request)
	if !expiry.After(time.Now()) {
		traceFailure(c, 401, "INVALID_TOKEN", "请重新登录")
		return
	}
	deadline := time.Now().Add(90 * time.Second)
	if expiry.Before(deadline) {
		deadline = expiry
	}
	ctx, cancel := context.WithDeadline(request, deadline)
	defer cancel()
	c.Request = c.Request.WithContext(ctx)
	controller := http.NewResponseController(c.Writer)
	if err := controller.SetReadDeadline(deadline); err == nil {
		defer controller.SetReadDeadline(time.Time{})
	}
	scope, node, question, ok := traceAskRequest(c)
	if !ok {
		return
	}

	// Only the handler goroutine touches Gin. An unbuffered channel provides
	// backpressure and guarantees the terminal frame follows every delta.
	type outcome struct {
		result service.AnswerResponse
		err    error
	}
	deltas := make(chan string)
	finished := make(chan outcome, 1)
	go func() {
		result, err := h.svc.AskStream(ctx, scope, node, question, func(text string) error {
			select {
			case deltas <- text:
				return nil
			case <-ctx.Done():
				return ctx.Err()
			}
		})
		finished <- outcome{result, err}
	}()

	// Delay committing status 200 until there is something to flush. Fast
	// permission, validation, disabled-model and upstream errors stay HTTP.
	c.Header("Content-Type", "text/event-stream; charset=utf-8")
	c.Header("X-Accel-Buffering", "no")
	heartbeat := time.NewTicker(10 * time.Second)
	defer heartbeat.Stop()
	for {
		select {
		case <-ctx.Done():
			endAskStreamError(request, c, ctx.Err())
			return
		case <-heartbeat.C:
			if !traceFrame(ctx, c.Writer, []byte(": heartbeat\n\n")) {
				return
			}
		case text := <-deltas:
			if !askFrame(ctx, c.Writer, "delta", gin.H{"text": text}) {
				return
			}
		case out := <-finished:
			if ctx.Err() != nil {
				endAskStreamError(request, c, ctx.Err())
			} else if out.err != nil {
				endAskStreamError(request, c, out.err)
			} else {
				askFrame(ctx, c.Writer, "done", traceAnswerEnvelope(c, out.result))
			}
			return
		}
	}
}

func askFrame(ctx context.Context, w http.ResponseWriter, event string, data any) bool {
	raw, err := json.Marshal(data)
	return err == nil && traceFrame(ctx, w, fmt.Appendf(nil, "event: %s\ndata: %s\n\n", event, raw))
}

// Only a sanitized failure can be written after our deadline. Never send
// another draft or citation after token expiry or a client disconnect.
func endAskStreamError(request context.Context, c *gin.Context, err error) {
	if request.Err() != nil {
		return
	}
	expired := !midware.TokenExpiry(request).After(time.Now())
	if !c.Writer.Written() {
		c.Writer.Header().Del("Content-Type")
		c.Writer.Header().Del("X-Accel-Buffering")
		if expired {
			traceFailure(c, 401, "INVALID_TOKEN", "请重新登录")
		} else {
			writeTraceEvidenceError(c, err)
		}
		return
	}
	_, code, message := modelFailure(err)
	switch {
	case expired:
		code, message = "INVALID_TOKEN", "请重新登录"
	case errors.Is(err, context.DeadlineExceeded):
		code, message = "DEADLINE_EXCEEDED", "请求超时"
	case code == "":
		code, message = "UNAVAILABLE", "回答中断，请稍后重试"
	}
	c.Set("trace_code", code)
	askFrame(request, c.Writer, "error", gin.H{"code": code, "message": message})
}
