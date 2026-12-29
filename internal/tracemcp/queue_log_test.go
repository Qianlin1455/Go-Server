package tracemcp

import (
	"bytes"
	"log/slog"
	"net/http"
	"strings"
	"testing"
)

func TestQueueDepthLog(t *testing.T) {
	var out bytes.Buffer
	c := testConfig(t, func(w http.ResponseWriter, r *http.Request) {
		if !me(w, r) {
			acknowledge(w, 1, false)
		}
	})
	q := openQueue(t, c)
	q.log = slog.New(slog.NewJSONHandler(&out, nil))
	op := start(t)
	ack := q.submit(t.Context(), op)
	raw := out.String()
	if ack.Delivery != "committed" || !strings.Contains(raw, `"pending":1`) || !strings.Contains(raw, `"pending":0`) {
		t.Fatal("missing queue counters")
	}
	for _, value := range []string{op.Session, op.ID, fakeToken, "只读调查"} {
		if strings.Contains(raw, value) {
			t.Fatal("private value in queue log")
		}
	}
}
