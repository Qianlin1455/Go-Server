package trace

import (
	"fmt"
	"reflect"
	"testing"
)

func TestReplayAllSplits(t *testing.T) {
	assertAllSplits(t, decodedDemo(t))
}

func TestReplayExtendedSplits(t *testing.T) {
	events := decodedDemo(t)
	// Keep the demo through its first check, then exercise state that must
	// survive a split: task ID, existing edges, blocked feature and check history.
	taskID := uint64(42)
	start := events[0].Payload.(SessionStarted)
	start.TaskID = &taskID
	events[0].Payload = start
	check := events[7].Payload.(CheckReported)
	check.Result, check.Summary = CheckResultFailed, "regression failed"
	history := append(events[:8:8],
		testEvent("block", NodeStatusChanged{ID: "evidence", Status: NodeStatusBlocked}),
		testEvent("import", EdgeAdded{From: "handler-file", To: "service-file", Kind: EdgeKindImports}),
		// A new operation reports the same relationship as demo-07.
		testEvent("confirm-call", events[6].Payload),
		testEvent("resume", NodeStatusChanged{ID: "evidence", Status: NodeStatusRunning}),
		testEvent("check-again", check),
		testEvent("fail", SessionFinished{Outcome: SessionStatusFailed, Summary: "investigation failed"}),
	)

	// Pin the expected semantics in addition to comparing the two paths.
	final := mustReplay(t, history)
	if final.TaskID == nil || *final.TaskID != 42 || final.Status != SessionStatusFailed ||
		final.Nodes["evidence"].Status != NodeStatusRunning || final.LastSeq != 14 {
		t.Fatalf("unexpected extended session: %+v", final)
	}
	if len(final.Edges) != 7 || final.Edges[5].SourceSeq != 7 ||
		final.Edges[6].Kind != EdgeKindImports || final.Edges[6].SourceSeq != 10 {
		t.Fatalf("repeated report changed the edges: %+v", final.Edges)
	}
	if len(final.Checks) != 2 || final.Checks[0].Result != CheckResultNotRun ||
		final.Checks[1].Result != CheckResultFailed || final.Checks[1].SourceSeq != 13 {
		t.Fatalf("expected both check reports: %+v", final.Checks)
	}
	assertAllSplits(t, history)
}

// The split is the number of events already projected. Include starting
// from zero and resuming at the end, where there is nothing left to apply.
func assertAllSplits(t *testing.T, events []Event) {
	t.Helper()
	// Build the reference snapshots independently. Never pass these to Apply:
	// a shared map or slice could otherwise hide mutations of a saved state.
	want := make([]SessionState, len(events)+1)
	for end := range want {
		want[end] = mustReplay(t, events[:end])
	}
	for split := 0; split <= len(events); split++ {
		t.Run(fmt.Sprintf("split-%02d", split), func(t *testing.T) {
			state := mustReplay(t, events[:split])
			saved := []SessionState{state}
			for i := split; i < len(events); i++ {
				next, err := Apply(state, events[i])
				if err != nil {
					t.Fatalf("applying event %d (%s): %v", i+1, events[i].OperationID, err)
				}
				assertProjectionAt(t, "after Apply", i+1, next, want[i+1])
				saved = append(saved, next)
				state = next
			}
			// Later calls must not rewrite any earlier snapshot. This also
			// checks the starting snapshot when the suffix is empty.
			for offset, snapshot := range saved {
				end := split + offset
				assertProjectionAt(t, "saved snapshot", end, snapshot, want[end])
			}
		})
	}
}

func assertProjectionAt(t *testing.T, phase string, end int, got, want SessionState) {
	t.Helper()
	if got.LastSeq != uint64(end) || !reflect.DeepEqual(got, want) {
		t.Fatalf("%s at event %d differs from full replay\n got: %+v\nwant: %+v", phase, end, got, want)
	}
}
