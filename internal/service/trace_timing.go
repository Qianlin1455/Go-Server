package service

import (
	"context"
	"time"
)

type traceTimingKey struct{}

// TraceTiming belongs to one synchronous HTTP request. Replay includes the
// ordered SQL reads, payload decoding and projection, without network writes.
type TraceTiming struct {
	Replays int
	Replay  time.Duration
}

func WithTraceTiming(ctx context.Context, timing *TraceTiming) context.Context {
	return context.WithValue(ctx, traceTimingKey{}, timing)
}

func timeTraceReplay(ctx context.Context) func() {
	timing, _ := ctx.Value(traceTimingKey{}).(*TraceTiming)
	if timing == nil {
		return func() {}
	}
	start := time.Now()
	return func() {
		timing.Replays++
		timing.Replay += time.Since(start)
	}
}
