package trace

import (
	"errors"
	"fmt"
	"reflect"
	"slices"
	"strings"
	"testing"
)

func decodedDemo(t *testing.T) []Event {
	t.Helper()
	raw := demoEvents(t)
	events := make([]Event, len(raw))
	for i, data := range raw {
		event, err := DecodeEvent(data)
		if err != nil {
			t.Fatalf("decode demo event %d: %v", i+1, err)
		}
		events[i] = event
	}
	return events
}

func mustReplay(t *testing.T, events []Event) SessionState {
	t.Helper()
	state, err := Replay(events)
	if err != nil {
		t.Fatal(err)
	}
	return state
}

func TestReplayDemo(t *testing.T) {
	events := decodedDemo(t)
	start := events[0].Payload.(SessionStarted)
	check := events[7].Payload.(CheckReported)
	finish := events[9].Payload.(SessionFinished)

	// Keep the protocol expectations independent of the projection. Reuse the
	// fixture's display text, but verify graph identity, locations and timing.
	nodes := []Node{
		{ID: RootNodeID, Kind: NodeKindRoot, Label: start.Title, CreatedSeq: 1},
		{ID: "evidence", ParentID: RootNodeID, Kind: NodeKindFeature, CreatedSeq: 2},
		{ID: "ask-api", ParentID: "evidence", Kind: NodeKindAPI, CreatedSeq: 3},
		{ID: "ask-service", ParentID: "evidence", Kind: NodeKindSymbol, CreatedSeq: 4},
		{ID: "handler-file", ParentID: "ask-api", Kind: NodeKindFile, CreatedSeq: 5,
			Path: "internal/handler/ask_handler.go", Action: FileActionRead, LineStart: 86, LineEnd: 86},
		{ID: "service-file", ParentID: "ask-service", Kind: NodeKindFile, CreatedSeq: 6,
			Path: "internal/service/ask_service.go", Action: FileActionRead, LineStart: 40, LineEnd: 63},
	}
	for i := 1; i < len(nodes); i++ {
		nodes[i].Label = events[i].Payload.(NodeAdded).Label
	}
	edges := []Edge{
		{From: RootNodeID, To: "evidence", Kind: EdgeKindContains, SourceSeq: 2},
		{From: "evidence", To: "ask-api", Kind: EdgeKindContains, SourceSeq: 3},
		{From: "evidence", To: "ask-service", Kind: EdgeKindContains, SourceSeq: 4},
		{From: "ask-api", To: "handler-file", Kind: EdgeKindContains, SourceSeq: 5},
		{From: "ask-service", To: "service-file", Kind: EdgeKindContains, SourceSeq: 6},
		{From: "ask-api", To: "ask-service", Kind: EdgeKindCalls, LocationID: "handler-file", SourceSeq: 7},
	}
	checks := []Check{{
		NodeID: "evidence", Name: check.Name, Result: CheckResultNotRun, Summary: check.Summary, SourceSeq: 8,
	}}

	for _, tc := range []struct {
		seq, nodes, edges, checks int
		feature                   NodeStatus
		session                   SessionStatus
	}{
		{1, 1, 0, 0, "", SessionStatusRunning},
		{2, 2, 1, 0, NodeStatusRunning, SessionStatusRunning},
		{3, 3, 2, 0, NodeStatusRunning, SessionStatusRunning},
		{4, 4, 3, 0, NodeStatusRunning, SessionStatusRunning},
		{5, 5, 4, 0, NodeStatusRunning, SessionStatusRunning},
		{6, 6, 5, 0, NodeStatusRunning, SessionStatusRunning},
		{7, 6, 6, 0, NodeStatusRunning, SessionStatusRunning},
		{8, 6, 6, 1, NodeStatusRunning, SessionStatusRunning},
		{9, 6, 6, 1, NodeStatusDone, SessionStatusRunning},
		{10, 6, 6, 1, NodeStatusDone, SessionStatusCompleted},
	} {
		t.Run(string(events[tc.seq-1].OperationID), func(t *testing.T) {
			state := mustReplay(t, events[:tc.seq])
			assertHierarchy(t, state)
			var summary string
			if tc.session == SessionStatusCompleted {
				summary = finish.Summary
			}
			if state.LastSeq != uint64(tc.seq) || state.Status != tc.session || state.Summary != summary ||
				state.Agent != start.Agent || state.TaskID != nil {
				t.Errorf("want seq %d, status %q, summary %q, agent %q, no task; got %+v",
					tc.seq, tc.session, summary, start.Agent, state)
			}
			wantNodes := slices.Clone(nodes[:tc.nodes])
			if tc.feature != "" {
				wantNodes[1].Status = tc.feature
			}
			if got := state.OrderedNodes(); !slices.Equal(got, wantNodes) {
				t.Errorf("nodes: got %+v, want %+v", got, wantNodes)
			}
			if want := edges[:tc.edges]; !slices.Equal(state.Edges, want) {
				t.Errorf("edges: got %+v, want %+v", state.Edges, want)
			}
			if want := checks[:tc.checks]; !slices.Equal(state.Checks, want) {
				t.Errorf("checks: got %+v, want %+v", state.Checks, want)
			}
		})
	}
}

func TestReplaySeventhEvent(t *testing.T) {
	events := decodedDemo(t)
	six := mustReplay(t, events[:6])
	seven := mustApply(t, six, events[6])
	if !reflect.DeepEqual(seven, mustReplay(t, events[:7])) {
		t.Fatal("incremental and full projections differ at event 7")
	}
}

func TestReplayInvalidReference(t *testing.T) {
	events := decodedDemo(t)
	// Skip demo-02, which creates the parent of the API in demo-03.
	assertRejected(t, events[:1], events[2], ErrInvalidReference)
}

func TestReplayAfterFinish(t *testing.T) {
	events := decodedDemo(t)
	for _, outcome := range []SessionStatus{SessionStatusCompleted, SessionStatusFailed, SessionStatusCancelled} {
		history := slices.Clone(events)
		history[9] = testEvent("finish", SessionFinished{Outcome: outcome, Summary: "end"})
		for _, index := range []int{0, 1, 6, 7, 8, 9} {
			extra := events[index]
			extra.OperationID = "new-operation"
			t.Run(string(outcome)+"/"+string(extra.Type), func(t *testing.T) {
				assertRejected(t, history, extra, ErrSessionClosed)
			})
		}
	}
}

func TestReplayInvalidProgress(t *testing.T) {
	events := decodedDemo(t)
	blocked := append(events[:8:8], testEvent("block", NodeStatusChanged{ID: "evidence", Status: NodeStatusBlocked}))
	for _, tc := range []struct {
		name    string
		history []Event
		payload Payload
		want    error
	}{
		{"unknown status", events[:8], NodeStatusChanged{ID: "evidence", Status: "completed"}, ErrInvalidEvent},
		{"blocked to done", blocked, events[8].Payload, ErrInvalidTransition},
		{"reopen done", events[:9], NodeStatusChanged{ID: "evidence", Status: NodeStatusRunning}, ErrInvalidTransition},
		{"change file", events[:8], NodeStatusChanged{ID: "handler-file", Status: NodeStatusDone}, ErrInvalidTransition},
		{"unknown feature", events[:8], NodeStatusChanged{ID: "unknown", Status: NodeStatusDone}, ErrInvalidReference},
		{"check missing node", events[:1], events[7].Payload, ErrInvalidReference},
		{"invalid outcome", events[:9], SessionFinished{Outcome: SessionStatusRunning, Summary: "end"}, ErrInvalidEvent},
	} {
		t.Run(tc.name, func(t *testing.T) {
			assertRejected(t, tc.history, testEvent("invalid", tc.payload), tc.want)
		})
	}
}

// Compare with an independently projected snapshot so a shared map or slice
// cannot hide a mutation in either the input or the returned state.
func assertRejected(t *testing.T, history []Event, bad Event, wantErr error) {
	t.Helper()
	want := mustReplay(t, history)
	before := mustReplay(t, history)
	got, err := Apply(before, bad)
	if !errors.Is(err, wantErr) {
		t.Fatalf("Apply: got %v, want %v", err, wantErr)
	}
	if !reflect.DeepEqual(before, want) || !reflect.DeepEqual(got, want) {
		t.Fatalf("Apply changed the snapshot: input %+v, result %+v, want %+v", before, got, want)
	}

	// Clip capacity to avoid overwriting a later element of the shared fixture.
	got, err = Replay(append(slices.Clip(history), bad))
	position := fmt.Sprintf("event %d (", len(history)+1)
	if !errors.Is(err, wantErr) || !strings.HasPrefix(err.Error(), position) {
		t.Fatalf("Replay: got %v, want %v at position %d", err, wantErr, len(history)+1)
	}
	if !reflect.DeepEqual(got, SessionState{}) {
		t.Fatalf("Replay exposed a partial snapshot: %+v", got)
	}
}
