package trace_test

import (
	"fmt"
	"testing"

	"GoServer/internal/trace"
	"GoServer/internal/trace/tracetest"
)

func TestReplayBenchmarkHistory(t *testing.T) {
	for _, tc := range []struct{ n, nodes, edges, checks int }{
		{100, 57, 70, 14},
		{1000, 573, 714, 142},
		{5000, 2857, 3570, 714},
	} {
		n := tc.n
		events := tracetest.History(n)
		seen := make(map[trace.OperationID]bool)
		for _, event := range events {
			if seen[event.OperationID] {
				t.Fatalf("duplicate operation %q", event.OperationID)
			}
			seen[event.OperationID] = true
		}
		got, err := trace.Replay(events)
		if err != nil || got.LastSeq != uint64(n) || got.Status != trace.SessionStatusCompleted ||
			len(got.Nodes) != tc.nodes || len(got.Edges) != tc.edges || len(got.Checks) != tc.checks {
			t.Fatalf("n=%d seq=%d nodes=%d edges=%d checks=%d err=%v", n, got.LastSeq, len(got.Nodes), len(got.Edges), len(got.Checks), err)
		}
		t.Logf("events=%d nodes=%d edges=%d checks=%d", n, len(got.Nodes), len(got.Edges), len(got.Checks))
	}
}

func BenchmarkTraceReplay(b *testing.B) {
	for _, n := range []int{100, 1000, 5000} {
		b.Run(fmt.Sprintf("events=%d", n), func(b *testing.B) {
			events := tracetest.History(n)
			b.ReportAllocs()
			for b.Loop() {
				got, err := trace.Replay(events)
				if err != nil || got.LastSeq != uint64(n) {
					b.Fatalf("seq=%d err=%v", got.LastSeq, err)
				}
			}
		})
	}
}
