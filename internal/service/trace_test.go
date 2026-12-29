package service

import (
	"errors"
	"reflect"
	"testing"

	"GoServer/internal/model"
	"GoServer/internal/repository"
	"GoServer/internal/trace"
	"GoServer/internal/trace/tracetest"
	"gorm.io/gorm"
)

func traceFixture(t *testing.T, db *gorm.DB) repository.TraceScope {
	t.Helper()
	u, p := createBindingTestProject(t, db)
	scope := repository.TraceScope{UserID: u.ID, ProjectID: p.ID}
	if err := db.Raw("SELECT UUID()").Row().Scan(&scope.SessionID); err != nil {
		t.Fatal(err)
	}
	return scope
}

func TestTraceRecord(t *testing.T) {
	tx := newGitHubBindingTestTx(t)
	svc := NewTraceService(tx)
	ctx, scope := t.Context(), traceFixture(t, tx)
	events := tracetest.History(10)
	assertReject := func(e trace.Event, want error) {
		t.Helper()
		if ack, err := svc.Record(ctx, scope, e); !errors.Is(err, want) || ack != (TraceReceipt{}) {
			t.Fatalf("want %v, got %+v %v", want, ack, err)
		}
	}
	assertReject(events[1], repository.ErrNotFound)
	for i, e := range events {
		ack, err := svc.Record(ctx, scope, e)
		if err != nil || ack.Seq != uint64(i+1) || ack.Seq != ack.LastSeq || ack.Duplicate {
			t.Fatalf("%d %+v %v", i, ack, err)
		}
		if i == 0 {
			assertReject(events[2], trace.ErrInvalidReference)
			conflict := events[0]
			conflict.OperationID = "another"
			assertReject(conflict, ErrTraceOperationConflict)
		}
	}
	for i, e := range events {
		ack, err := svc.Record(ctx, scope, e)
		if err != nil || ack.Seq != uint64(i+1) || ack.LastSeq != 10 || !ack.Duplicate || ack.Status != trace.SessionStatusCompleted {
			t.Fatalf("%d %+v %v", i, ack, err)
		}
	}
	changed := events[1]
	changed.Payload = trace.NodeAdded{Kind: "feature", ID: "new", ParentID: "root", Label: "new"}
	assertReject(changed, ErrTraceOperationConflict)
	changed.OperationID = "new"
	assertReject(changed, trace.ErrSessionClosed)
	graph, err := NewTraceService(tx).Graph(ctx, scope)
	expected, _ := trace.Replay(events)
	if err != nil || !reflect.DeepEqual(graph, expected) {
		t.Fatalf("graph differs after restart: %v", err)
	}
	page, status, err := svc.Events(ctx, scope, 5, 2)
	if err != nil || status != graph.Status || !page.HasMore || page.LastSeq != 10 || page.Events[1].Seq != 7 {
		t.Fatalf("page=%+v err=%v", page, err)
	}
	if _, _, err := svc.Events(ctx, scope, 11, 1); !errors.Is(err, repository.ErrInvalidPagination) {
		t.Fatal(err)
	}
}

func TestTraceOwnership(t *testing.T) {
	tx := newGitHubBindingTestTx(t)
	svc := NewTraceService(tx)
	ctx, a, b := t.Context(), traceFixture(t, tx), traceFixture(t, tx)
	start := tracetest.History(2)[0]
	task := model.Task{UserID: a.UserID, ProjectID: a.ProjectID, Title: "T"}
	if err := repository.CreateTask(ctx, tx, &task); err != nil {
		t.Fatal(err)
	}
	linked := start
	linked.Payload = trace.SessionStarted{Title: "T", Agent: "codex", TaskID: &task.ID}
	if _, err := svc.Record(ctx, b, linked); !errors.Is(err, repository.ErrNotFound) {
		t.Fatal(err)
	}
	if _, err := svc.Record(ctx, a, linked); err != nil {
		t.Fatal(err)
	}
	b.SessionID = a.SessionID
	if _, err := svc.Record(ctx, b, start); !errors.Is(err, repository.ErrNotFound) {
		t.Fatal(err)
	}
	if _, err := svc.Graph(ctx, b); !errors.Is(err, repository.ErrNotFound) {
		t.Fatal(err)
	}
	if err := tx.Model(&model.Project{}).Where("id=?", a.ProjectID).Update("status", model.ProjectStatusArchived).Error; err != nil {
		t.Fatal(err)
	}
	if _, err := svc.Record(ctx, a, tracetest.History(2)[1]); !errors.Is(err, ErrTraceReadOnly) {
		t.Fatal(err)
	}
	if st, err := svc.Graph(ctx, a); err != nil || st.LastSeq != 1 || st.TaskID == nil || *st.TaskID != task.ID {
		t.Fatal(err)
	}
}
