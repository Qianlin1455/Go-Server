package repository

import (
	"context"
	"errors"
	"testing"

	"GoServer/internal/model"
	"GoServer/internal/trace"

	"gorm.io/gorm"
)

func traceTestScope(t *testing.T, db *gorm.DB) TraceScope {
	t.Helper()
	user, project := setupGitHubTestProject(t, t.Context(), db, "trace")
	scope := TraceScope{UserID: user.ID, ProjectID: project.ID}
	if err := db.Raw("SELECT UUID()").Row().Scan(&scope.SessionID); err != nil {
		t.Fatal(err)
	}
	return scope
}

func TestTraceSessionScope(t *testing.T) {
	ctx, tx := t.Context(), setupTestTx(t)
	scope := traceTestScope(t, tx)
	other := traceTestScope(t, tx)
	project := model.Project{UserID: scope.UserID, Name: "second"}
	if err := CreateProject(ctx, tx, &project); err != nil {
		t.Fatal(err)
	}
	task := model.Task{ProjectID: scope.ProjectID, UserID: scope.UserID, Title: "调查"}
	if err := CreateTask(ctx, tx, &task); err != nil {
		t.Fatal(err)
	}
	start := trace.SessionStarted{Title: "追踪源码", Agent: "codex", TaskID: &task.ID}
	wrongProject, wrongUser := scope, scope
	wrongProject.ProjectID = project.ID
	wrongUser.UserID = other.UserID
	if err := CreateTraceSession(ctx, tx, wrongProject, start); !errors.Is(err, ErrNotFound) {
		t.Fatalf("same user's task from another project: %v", err)
	}
	if err := CreateTraceSession(ctx, tx, wrongUser, trace.SessionStarted{Title: "test", Agent: "test"}); !errors.Is(err, ErrNotFound) {
		t.Fatalf("another user's project: %v", err)
	}
	if err := CreateTraceSession(ctx, tx, scope, start); err != nil {
		t.Fatal(err)
	}
	if err := CreateTraceSession(ctx, tx, scope, start); !errors.Is(err, ErrAlreadyExists) {
		t.Fatalf("duplicate ID: %v", err)
	}
	got, err := GetTraceSessionForUpdate(ctx, tx, scope)
	if err != nil || got.ID != scope.SessionID || got.UserID != scope.UserID || got.ProjectID != scope.ProjectID ||
		got.Title != start.Title || got.Agent != start.Agent || got.TaskID == nil || *got.TaskID != task.ID ||
		got.Status != trace.SessionStatusRunning || got.LastSeq != 0 || got.EndedAt != nil ||
		got.StartedAt.IsZero() || !got.StartedAt.Equal(got.UpdatedAt) || got.ImportJobID != nil || got.RevisionSHA != nil {
		t.Fatalf("new session = %+v, err = %v", got, err)
	}
	for _, denied := range []TraceScope{wrongUser, wrongProject, other} {
		if row, err := GetTraceSession(ctx, tx, denied); row != nil || !errors.Is(err, ErrNotFound) {
			t.Fatalf("read outside scope: %+v, %v", row, err)
		}
		if row, err := GetTraceSessionForUpdate(ctx, tx, denied); row != nil || !errors.Is(err, ErrNotFound) {
			t.Fatalf("lock outside scope: %+v, %v", row, err)
		}
	}
	cancelled, cancel := context.WithCancel(ctx)
	cancel()
	if _, err := GetTraceSession(cancelled, tx, scope); !errors.Is(err, context.Canceled) || !errors.Is(err, ErrStorage) {
		t.Fatalf("lost cancellation: %v", err)
	}
}

func TestTraceRequiresTransaction(t *testing.T) {
	ctx, db := t.Context(), setupTestDB(t)
	if err := CreateTraceSession(ctx, db, TraceScope{}, trace.SessionStarted{}); !errors.Is(err, gorm.ErrInvalidTransaction) {
		t.Fatalf("create without transaction: %v", err)
	}
	if _, err := GetTraceSessionForUpdate(ctx, db, TraceScope{}); !errors.Is(err, gorm.ErrInvalidTransaction) {
		t.Fatalf("lock without transaction: %v", err)
	}
	if err := AppendTraceEvent(ctx, db, TraceScope{}, 1, trace.Event{}, trace.SessionStatusRunning); !errors.Is(err, gorm.ErrInvalidTransaction) {
		t.Fatalf("append without transaction: %v", err)
	}
}
