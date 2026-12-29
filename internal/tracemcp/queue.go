package tracemcp

import (
	"bytes"
	"context"
	"log/slog"
	"math/rand/v2"
	"os"
	"path/filepath"
	"slices"
	"sync"
	"time"
)

// A single writer handles acceptance, HTTP and acknowledgement. A failed
// session head blocks only that session, except for credential failures.
type queue struct {
	mu sync.Mutex
	*store
	api       *api
	paused    string
	sending   bool
	broken    bool
	log       *slog.Logger
	lastDepth int
}

// Called with mu held. Counters only, never event bodies or credentials.
func (q *queue) reportDepth() {
	if q.log != nil && q.lastDepth != len(q.pending) {
		q.lastDepth = len(q.pending)
		q.log.Info("trace_queue", "pending", q.lastDepth)
	}
}

func (q *queue) submit(ctx context.Context, op operation) result {
	q.mu.Lock()
	defer q.mu.Unlock()
	rejected := result{Session: op.Session, ID: op.ID, Delivery: "rejected"}
	if q.broken {
		rejected.Code = "QUEUE_IO"
		return rejected
	}
	var head *record
	for _, r := range q.pending {
		if r.Operation.Session != op.Session {
			continue
		}
		if head == nil {
			head = r
		}
		if r.Operation.ID == op.ID {
			if !bytes.Equal(op.Body, r.Operation.Body) {
				rejected.Code = "OPERATION_CONFLICT"
				return rejected
			}
			return q.waiting(op, head)
		}
	}
	if len(q.pending) >= capacity {
		rejected.Code = "QUEUE_FULL"
		return rejected
	}
	q.next++
	item := &record{Target: q.api.target, Operation: op, name: recordName(q.next)}
	if q.save(item) != nil {
		q.broken = true
		rejected.Code = "QUEUE_IO"
		return rejected
	}
	q.pending = append(q.pending, item)
	q.reportDepth()
	if head != nil {
		return q.waiting(op, head)
	}
	if q.paused != "" || q.sending {
		return q.waiting(op, item)
	}
	return q.deliver(ctx, len(q.pending)-1)
}

func (q *queue) waiting(op operation, head *record) result {
	r := result{Delivery: "queued", Code: head.Code, Session: op.Session, ID: op.ID}
	switch {
	case q.broken:
		r.Code = "QUEUE_IO"
		r.Message = "Queue unavailable. Stop the adapter and check local storage."
	case q.paused != "":
		r.Code = q.paused
		r.Message = "Sign in as the original account, refresh TRACE_TOKEN and restart the adapter."
	case head.Blocked:
		r.Message = "Session paused at an earlier or rejected operation. Inspect pending records before retrying."
	case head.Operation.ID != op.ID:
		r.Code = "WAITING_FOR_PREDECESSOR"
	case r.Code == "":
		r.Code = "QUEUED"
	}
	return r
}

func backoff(attempt uint32) time.Duration {
	ceiling := time.Second << min(attempt, 6)
	return ceiling/2 + rand.N(ceiling/2)
}

// deliver starts and returns with mu held. While the request is in flight,
// new calls can append durable records but never remove or overtake this one.
func (q *queue) deliver(ctx context.Context, i int) result {
	item := q.pending[i]
	op := item.Operation
	q.sending = true
	q.mu.Unlock()
	ack, fail := q.api.send(ctx, op)
	q.mu.Lock()
	q.sending = false
	if ack != nil {
		r := result{Delivery: "committed", Code: "SUCCESS", Session: op.Session, ID: op.ID, receipt: ack}
		if os.Remove(filepath.Join(q.dir, item.name)) != nil {
			q.broken = true
			r.Code = "QUEUE_CLEANUP"
			r.Message = "Server committed. Local cleanup failed. Check storage and restart with the same queue."
			return r
		}
		q.pending = slices.Delete(q.pending, i, i+1)
		q.reportDepth()
		return r
	}
	item.Attempts++
	item.Code = fail.code
	item.Blocked = fail.blocked
	item.RetryAt = time.Time{}
	if fail.code == "AUTH_REQUIRED" || fail.code == "ACCOUNT_MISMATCH" {
		q.paused = fail.code // process credentials cannot change until restart
		item.Blocked = false
	} else if !fail.blocked {
		item.RetryAt = time.Now().UTC().Add(max(backoff(item.Attempts), fail.retryAfter))
	}
	if q.save(item) != nil {
		q.broken = true
	}
	return q.waiting(op, item)
}

func (q *queue) drain(ctx context.Context, manual bool) {
	q.mu.Lock()
	defer q.mu.Unlock()
	blocked := make(map[string]bool)
	for i := 0; i < len(q.pending) && ctx.Err() == nil && !q.broken && !q.sending && q.paused == ""; {
		r := q.pending[i]
		sid := r.Operation.Session
		if blocked[sid] {
			i++
			continue
		}
		// Even an explicit retry must respect the API's rate limit.
		if (!manual && r.Blocked) || ((!manual || r.Code == "RATE_LIMITED") && time.Now().Before(r.RetryAt)) {
			blocked[sid] = true
			i++
			continue
		}
		if q.deliver(ctx, i).Delivery != "committed" {
			blocked[sid] = true
			i++
		}
	}
}

func (q *queue) recoverPending(ctx context.Context) {
	ticker := time.NewTicker(500 * time.Millisecond)
	defer ticker.Stop()
	for {
		q.drain(ctx, false)
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}
