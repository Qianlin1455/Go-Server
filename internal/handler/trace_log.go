package handler

import (
	"log/slog"
	"net/http"
	"strings"
	"sync/atomic"
	"time"

	"GoServer/internal/service"

	"github.com/gin-gonic/gin"
)

// Log route templates only. Raw URLs, headers, SQL errors, questions, node
// identifiers and tool arguments can all contain project or user material.
func RequestLog(log *slog.Logger) gin.HandlerFunc {
	var failures, duplicates atomic.Uint64
	return func(c *gin.Context) {
		started := time.Now()
		route := c.FullPath()
		isTrace := strings.HasPrefix(route, "/api/v1"+traceBase)
		var timing service.TraceTiming
		if isTrace {
			c.Request = c.Request.WithContext(service.WithTraceTiming(c.Request.Context(), &timing))
		}
		c.Next()
		status := c.Writer.Status()
		args := []any{"request_id", c.GetString("request_id"), "method", c.Request.Method,
			"route", route, "status", status, "duration_us", time.Since(started).Microseconds()}
		if isTrace {
			code := c.GetString("trace_code")
			if code == "" {
				if status < 400 {
					code = "SUCCESS"
				} else {
					code = http.StatusText(status)
				}
			}
			sid := c.Param("sid")
			if !sessionIDPattern.MatchString(sid) {
				sid = ""
			}
			dup := c.GetBool("trace_duplicate")
			if dup {
				duplicates.Add(1)
			}
			if c.GetBool("trace_commit_failed") {
				failures.Add(1)
			}
			args = append(args, "session_id", sid, "seq", c.GetUint64("trace_seq"), "code", code, "duplicate", dup,
				"commit_failures_total", failures.Load(), "duplicates_total", duplicates.Load(),
				"active_streams", activeStreams.Load(), "replays", timing.Replays, "replay_us", timing.Replay.Microseconds())
		}
		log.Info("http", args...)
	}
}

var activeStreams atomic.Int64
