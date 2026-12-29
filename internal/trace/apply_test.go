package trace

import (
	"errors"
	"math"
	"reflect"
	"testing"
)

func testEvent(id OperationID, payload Payload) Event {
	return Event{Version: ProtocolVersion, OperationID: id, Type: payload.eventType(), Payload: payload}
}

func mustApply(t *testing.T, state SessionState, event Event) SessionState {
	t.Helper()
	got, err := Apply(state, event)
	if err != nil {
		t.Fatal(err)
	}
	return got
}

func TestSessionLifecycle(t *testing.T) {
	empty := mustReplay(t, nil)
	if !reflect.DeepEqual(empty, SessionState{}) {
		t.Fatalf("nonempty initial state: %+v", empty)
	}
	id := uint64(42)
	start := testEvent("start", SessionStarted{Title: "investigate", Agent: "fixture", TaskID: &id})
	running := mustApply(t, empty, start)
	id = 99
	root := Node{ID: RootNodeID, Kind: NodeKindRoot, Label: "investigate", CreatedSeq: 1}
	if running.Status != SessionStatusRunning || running.Agent != "fixture" || running.LastSeq != 1 ||
		len(running.Nodes) != 1 || running.Nodes[RootNodeID] != root || running.TaskID == nil || *running.TaskID != 42 {
		t.Fatalf("unexpected starting state: %+v", running)
	}
	if _, err := Apply(running, start); !errors.Is(err, ErrInvalidTransition) {
		t.Fatalf("second start: %v", err)
	}
	for _, outcome := range []SessionStatus{SessionStatusCompleted, SessionStatusFailed, SessionStatusCancelled} {
		finish := testEvent("finish", SessionFinished{Outcome: outcome, Summary: "end"})
		if _, err := Apply(empty, finish); !errors.Is(err, ErrInvalidTransition) {
			t.Fatalf("finish before start: %v", err)
		}
		end := mustApply(t, running, finish)
		if end.Status != outcome || end.Summary != "end" || end.LastSeq != 2 || end.Nodes[RootNodeID] != root {
			t.Fatalf("unexpected end state: %+v", end)
		}
		if _, err := Apply(end, start); !errors.Is(err, ErrSessionClosed) {
			t.Fatalf("reopened %s session: %v", outcome, err)
		}
	}
}

func TestFeatureProgress(t *testing.T) {
	events := decodedDemo(t)
	running := mustReplay(t, events[:3])
	block := testEvent("block", NodeStatusChanged{ID: "evidence", Status: NodeStatusBlocked})
	resume := testEvent("resume", NodeStatusChanged{ID: "evidence", Status: NodeStatusRunning})
	done := events[8]
	blocked := mustApply(t, running, block)
	resumed := mustApply(t, blocked, resume)
	finished := mustApply(t, resumed, done)
	if blocked.Nodes["evidence"].Status != NodeStatusBlocked ||
		resumed.Nodes["evidence"].Status != NodeStatusRunning ||
		finished.Nodes["evidence"].Status != NodeStatusDone || finished.Status != SessionStatusRunning {
		t.Fatal("feature status must progress independently of the session")
	}
	for _, tc := range []struct {
		name   string
		before SessionState
		event  Event
		want   error
	}{
		{"repeat", running, resume, ErrInvalidTransition},
		{"blocked to done", blocked, done, ErrInvalidTransition},
		{"restart done feature", finished, resume, ErrInvalidTransition},
		{"change API", running, testEvent("api", NodeStatusChanged{ID: "ask-api", Status: NodeStatusDone}), ErrInvalidTransition},
		{"unknown node", running, testEvent("missing", NodeStatusChanged{ID: "missing", Status: NodeStatusBlocked}), ErrInvalidReference},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got, err := Apply(tc.before, tc.event)
			if !errors.Is(err, tc.want) || !reflect.DeepEqual(got, tc.before) {
				t.Fatalf("want unchanged state and %v, got %+v, %v", tc.want, got, err)
			}
		})
	}
}

func TestCheckHistorySurvivesFinish(t *testing.T) {
	events := decodedDemo(t)
	report := events[7].Payload.(CheckReported)
	if _, err := Apply(mustReplay(t, events[:1]), events[7]); !errors.Is(err, ErrInvalidReference) {
		t.Fatalf("check on missing feature: %v", err)
	}
	report.Result, report.Summary = CheckResultFailed, "failure"
	failed := testEvent("first-run", report)
	report.Result, report.Summary = CheckResultPassed, "success"
	passed := testEvent("rerun", report)
	final := mustReplay(t, []Event{events[0], events[1], events[7], failed, passed, events[9]})
	if final.Nodes["evidence"].Status != NodeStatusRunning || final.Status != SessionStatusCompleted ||
		final.Summary != events[9].Payload.(SessionFinished).Summary || len(final.Checks) != 3 {
		t.Fatalf("lost progress or checks: %+v", final)
	}
	for i, result := range []CheckResult{CheckResultNotRun, CheckResultFailed, CheckResultPassed} {
		check := final.Checks[i]
		if check.Name != report.Name || check.NodeID != report.NodeID || check.Result != result || check.SourceSeq != uint64(i+3) {
			t.Fatalf("unexpected check %d: %+v", i, check)
		}
	}
}

func TestSnapshotIsolation(t *testing.T) {
	events := decodedDemo(t)
	start := events[0].Payload.(SessionStarted)
	id := uint64(42)
	start.TaskID = &id
	jobID := uint64(15)
	start.ImportJobID = &jobID
	events[0].Payload = &start
	before := mustReplay(t, events[:8])
	want := mustReplay(t, events[:8])
	after := mustApply(t, before, events[8])
	if after.Nodes["evidence"].Status != NodeStatusDone || before.Nodes["evidence"].Status != NodeStatusRunning {
		t.Fatal("progress overwrote the original snapshot")
	}
	// Even intentional mutations of the result must not affect other snapshots
	// or the event stream. Include fields that this step did not update.
	delete(after.Nodes, RootNodeID)
	after.Edges[0].From = "edited"
	after.Checks[0].Result = CheckResultPassed
	*after.TaskID = 77
	*after.ImportJobID = 99
	if jobID != 15 || *before.ImportJobID != 15 {
		t.Fatal("import job ID shared across snapshots or events")
	}
	if id != 42 || !reflect.DeepEqual(before, want) || !reflect.DeepEqual(mustReplay(t, events[:8]), want) {
		t.Fatal("snapshots share mutable data with each other or with the input")
	}
}

func TestRejectMalformedGoEvent(t *testing.T) {
	events := decodedDemo(t)
	before := mustReplay(t, events[:4])
	want := mustReplay(t, events[:4])
	for _, tc := range []struct {
		name string
		edit func(*Event)
	}{
		{"bad version", func(e *Event) { e.Version++ }},
		{"missing operation", func(e *Event) { e.OperationID = "" }},
		{"unknown type", func(e *Event) { e.Type = "unknown" }},
		{"wrong payload", func(e *Event) { e.Payload = events[7].Payload }},
		{"nil payload", func(e *Event) { e.Payload = nil }},
		{"typed nil", func(e *Event) { e.Payload = (*NodeAdded)(nil) }},
		{"missing file fields", func(e *Event) {
			e.Payload = NodeAdded{ID: "file", ParentID: "ask-api", Kind: NodeKindFile, Label: "file"}
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			bad := events[4]
			tc.edit(&bad)
			got, err := Apply(before, bad)
			if !errors.Is(err, ErrInvalidEvent) || !reflect.DeepEqual(got, want) || !reflect.DeepEqual(before, want) {
				t.Fatalf("invalid report was not rejected cleanly: %+v, %v", got, err)
			}
		})
	}
	next := mustApply(t, before, events[4])
	if next.LastSeq != 5 || next.Nodes["handler-file"].CreatedSeq != 5 {
		t.Fatal("a rejected event consumed a sequence number")
	}
}

func TestRejectInvalidSessionState(t *testing.T) {
	events := decodedDemo(t)
	for _, state := range []SessionState{
		{Status: "unknown"},
		{Status: SessionStatusRunning, LastSeq: math.MaxUint64},
	} {
		got, err := Apply(state, events[9])
		if !errors.Is(err, ErrInvalidTransition) || !reflect.DeepEqual(got, state) {
			t.Fatalf("unexpected transition: %+v, %v", got, err)
		}
	}
}
