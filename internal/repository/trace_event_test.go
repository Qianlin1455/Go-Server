package repository

import (
	"encoding/json/v2"
	"errors"
	"testing"

	"GoServer/internal/trace"

	"gorm.io/gorm"
)

func startTrace(t *testing.T, tx *gorm.DB, scope TraceScope, start trace.SessionStarted) {
	t.Helper()
	if err := CreateTraceSession(t.Context(), tx, scope, start); err != nil {
		t.Fatal(err)
	}
	event := trace.Event{Version: 1, OperationID: "op", Type: trace.EventSessionStarted, Payload: start}
	if err := AppendTraceEvent(t.Context(), tx, scope, 1, event, trace.SessionStatusRunning); err != nil {
		t.Fatal(err)
	}
}

func TestTraceEventOperations(t *testing.T) {
	ctx, tx := t.Context(), setupTestTx(t)
	scope := traceTestScope(t, tx)
	start := trace.SessionStarted{Title: "调查", Agent: "codex"}
	startTrace(t, tx, scope, start)
	other := traceTestScope(t, tx)
	startTrace(t, tx, other, trace.SessionStarted{Title: "another session", Agent: "agent"})
	event := trace.Event{Version: 1, OperationID: "OP", Type: trace.EventNodeAdded,
		Payload: trace.NodeAdded{ID: "feature", Kind: trace.NodeKindFeature, ParentID: trace.RootNodeID, Label: "测试"}}
	wrongUser, wrongProject := scope, scope
	wrongUser.UserID = other.UserID
	wrongProject.ProjectID = other.ProjectID
	for _, denied := range []TraceScope{wrongUser, wrongProject} {
		if row, err := GetTraceEventByOperation(ctx, tx, denied, "op"); !errors.Is(err, ErrNotFound) || row != nil {
			t.Fatalf("read outside scope: %+v, %v", row, err)
		}
		if err := AppendTraceEvent(ctx, tx, denied, 2, event, trace.SessionStatusRunning); !errors.Is(err, ErrNotFound) {
			t.Fatalf("write outside scope: %v", err)
		}
	}
	if err := AppendTraceEvent(ctx, tx, scope, 2, event, trace.SessionStatusRunning); err != nil {
		t.Fatal(err)
	}
	if err := AppendTraceEvent(ctx, tx, scope, 3, event, trace.SessionStatusRunning); !errors.Is(err, ErrAlreadyExists) {
		t.Fatalf("duplicate operation: %v", err)
	}
	finish := trace.Event{Version: 1, OperationID: "op ", Type: trace.EventSessionFinished,
		Payload: trace.SessionFinished{Outcome: trace.SessionStatusFailed, Summary: "检查失败"}}
	if err := AppendTraceEvent(ctx, tx, scope, 2, finish, trace.SessionStatusFailed); !errors.Is(err, ErrAlreadyExists) {
		t.Fatalf("duplicate sequence: %v", err)
	}
	if err := AppendTraceEvent(ctx, tx, scope, 3, finish, trace.SessionStatusFailed); err != nil {
		t.Fatal(err)
	}
	got, err := GetTraceSession(ctx, tx, scope)
	if err != nil || got.Status != trace.SessionStatusFailed || got.LastSeq != 3 || got.EndedAt == nil ||
		!got.EndedAt.Equal(got.UpdatedAt) || got.TaskID != nil {
		t.Fatalf("finished: %+v, %v", got, err)
	}
	for i, id := range []trace.OperationID{"op", "OP", "op "} {
		row, err := GetTraceEventByOperation(ctx, tx, scope, id)
		if err != nil || row.OperationID != id || row.SessionID != scope.SessionID || row.Seq != uint64(i+1) ||
			row.Version != 1 || row.CreatedAt.IsZero() {
			t.Fatalf("operation %q: %+v, %v", id, row, err)
		}
		if i == 0 {
			var initial trace.SessionStarted
			if err := json.Unmarshal([]byte(row.Payload), &initial); err != nil || initial != start {
				t.Fatalf("wrong initial payload: %+v, %v", initial, err)
			}
		}
	}
	if row, err := GetTraceEventByOperation(ctx, tx, scope, "absent"); row != nil || !errors.Is(err, ErrNotFound) {
		t.Fatalf("missing operation: %+v, %v", row, err)
	}
}
