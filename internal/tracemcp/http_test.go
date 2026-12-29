package tracemcp

import (
	"fmt"
	"net/http"
	"testing"
)

func TestProjectReadOnly(t *testing.T) {
	c := testConfig(t, func(w http.ResponseWriter, r *http.Request) {
		if me(w, r) {
			return
		}
		w.WriteHeader(http.StatusConflict)
		fmt.Fprint(w, `{"code":"PROJECT_READ_ONLY","message":"项目已归档"}`)
	})
	q := openQueue(t, c)
	got := q.submit(t.Context(), start(t))
	if got.Code != "PROJECT_READ_ONLY" || got.Delivery != "queued" || len(q.pending) != 1 || !q.pending[0].Blocked {
		t.Fatalf("expected suspended PROJECT_READ_ONLY, got %s (%s)", got.Code, got.Delivery)
	}
}
