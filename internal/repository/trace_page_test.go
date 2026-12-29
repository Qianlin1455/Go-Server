package repository

import (
	"encoding/json/jsontext"
	"encoding/json/v2"
	"errors"
	"math"
	"os"
	"reflect"
	"testing"

	"GoServer/internal/model"
	"GoServer/internal/trace"
)

func TestTraceSessionPages(t *testing.T) {
	ctx, tx := t.Context(), setupTestTx(t)
	scope := traceTestScope(t, tx)
	task := model.Task{UserID: scope.UserID, ProjectID: scope.ProjectID, Title: "trace"}
	if err := CreateTask(ctx, tx, &task); err != nil {
		t.Fatal(err)
	}
	base := scope.SessionID[1:]
	start := trace.SessionStarted{Title: "调查", Agent: "agent"}
	for _, prefix := range []string{"1", "2", "3"} {
		scope.SessionID = prefix + base
		if prefix != "1" {
			start.TaskID = &task.ID
		}
		startTrace(t, tx, scope, start)
	}
	// 2 and 1 share a timestamp. The largest ID (3) is older than both.
	if err := tx.Exec(`UPDATE trace_sessions SET updated_at =
		IF(id = ?, '2026-01-01 00:00:00.000', '2026-01-01 00:00:00.001')
		WHERE project_id = ?`, scope.SessionID, scope.ProjectID).Error; err != nil {
		t.Fatal(err)
	}
	other := traceTestScope(t, tx)
	startTrace(t, tx, other, trace.SessionStarted{Title: "other", Agent: "agent"})
	var cursor *TraceSessionCursor
	for i, prefix := range []string{"2", "1", "3"} {
		page, err := ListTraceSessions(ctx, tx, scope.UserID, scope.ProjectID, nil, cursor, 1)
		if err != nil || len(page.Sessions) != 1 || page.Sessions[0].ID != prefix+base ||
			(page.Next != nil) != (i < 2) {
			t.Fatalf("page %d: %+v, %v", i, page, err)
		}
		cursor = page.Next
	}
	filtered, err := ListTraceSessions(ctx, tx, scope.UserID, scope.ProjectID, &task.ID, nil, 2)
	if err != nil || len(filtered.Sessions) != 2 || filtered.Next != nil ||
		filtered.Sessions[0].ID != "2"+base || filtered.Sessions[1].ID != "3"+base {
		t.Fatalf("task filter: %+v, %v", filtered, err)
	}
	hidden, err := ListTraceSessions(ctx, tx, other.UserID, scope.ProjectID, nil, nil, 10)
	if err != nil || len(hidden.Sessions) != 0 || hidden.Next != nil {
		t.Fatalf("outside scope: %+v, %v", hidden, err)
	}
	for _, limit := range []int{0, 101} {
		if _, err := ListTraceSessions(ctx, tx, scope.UserID, scope.ProjectID, nil, nil, limit); !errors.Is(err, ErrInvalidPagination) {
			t.Fatalf("limit %d: %v", limit, err)
		}
	}
	if _, err := ListTraceSessions(ctx, tx, scope.UserID, scope.ProjectID, nil, &TraceSessionCursor{}, 1); !errors.Is(err, ErrInvalidPagination) {
		t.Fatalf("incomplete cursor: %v", err)
	}
}

func TestTraceEventPagesReplayDemo(t *testing.T) {
	ctx, tx := t.Context(), setupTestTx(t)
	scope := traceTestScope(t, tx)
	raw, err := os.ReadFile("../../docs/Go-Server-v2.0-trace-demo.json")
	if err != nil {
		t.Fatal(err)
	}
	var demo struct {
		Events []jsontext.Value `json:"events"`
	}
	if err := json.Unmarshal(raw, &demo); err != nil || len(demo.Events) != 10 {
		t.Fatalf("demo: %d events, %v", len(demo.Events), err)
	}
	var want trace.SessionState
	for i, data := range demo.Events {
		event, err := trace.DecodeEvent(data)
		if err != nil {
			t.Fatal(err)
		}
		if i == 0 {
			if err := CreateTraceSession(ctx, tx, scope, event.Payload.(trace.SessionStarted)); err != nil {
				t.Fatal(err)
			}
		}
		want, err = trace.Apply(want, event)
		if err != nil {
			t.Fatal(err)
		}
		if err := AppendTraceEvent(ctx, tx, scope, want.LastSeq, event, want.Status); err != nil {
			t.Fatalf("append %d: %v", i+1, err)
		}
	}

	var after uint64
	var events []trace.Event
	for i, size := range []int{3, 3, 3, 1} {
		page, err := ListTraceEvents(ctx, tx, scope, after, 3)
		if err != nil || page.LastSeq != 10 || page.HasMore != (i < 3) || len(page.Events) != size {
			t.Fatalf("after %d: %+v, %v", after, page, err)
		}
		for _, row := range page.Events {
			if row.Seq != after+1 || row.SessionID != scope.SessionID {
				t.Fatalf("after %d: %+v", after, row)
			}
			wire, err := json.Marshal(map[string]any{"v": row.Version, "operation_id": row.OperationID,
				"type": row.Type, "payload": jsontext.Value(row.Payload)})
			if err != nil {
				t.Fatal(err)
			}
			event, err := trace.DecodeEvent(wire)
			if err != nil {
				t.Fatal(err)
			}
			events = append(events, event)
			after = row.Seq
		}
	}
	got, err := trace.Replay(events)
	if err != nil || !reflect.DeepEqual(got, want) {
		t.Fatalf("stored events produced %+v, want %+v, err %v", got, want, err)
	}
	for _, end := range []uint64{10, math.MaxUint64} {
		page, err := ListTraceEvents(ctx, tx, scope, end, 200)
		if err != nil || len(page.Events) != 0 || page.LastSeq != 10 || page.HasMore {
			t.Fatalf("past end: %+v, %v", page, err)
		}
	}
	for _, limit := range []int{-1, 0, 201} {
		if _, err := ListTraceEvents(ctx, tx, scope, 0, limit); !errors.Is(err, ErrInvalidPagination) {
			t.Fatalf("limit %d: %v", limit, err)
		}
	}
	denied := scope
	denied.UserID++
	if page, err := ListTraceEvents(ctx, tx, denied, 0, 10); page != nil || !errors.Is(err, ErrNotFound) {
		t.Fatalf("outside scope: %+v, %v", page, err)
	}

	// Deliberately corrupt this rolled-back fixture. A missing event must not
	// produce a page that lets the reader advance beyond the gap.
	if err := tx.Exec("DELETE FROM trace_events WHERE session_id = ? AND seq = 7", scope.SessionID).Error; err != nil {
		t.Fatal(err)
	}
	for _, limit := range []int{2, 200} {
		if page, err := ListTraceEvents(ctx, tx, scope, 6, limit); page != nil || !errors.Is(err, ErrStorage) {
			t.Fatalf("gap with limit %d: %+v, %v", limit, page, err)
		}
	}
}
