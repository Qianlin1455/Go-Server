package repository

import (
	"errors"
	"testing"

	"GoServer/internal/model"
	"GoServer/internal/trace"
)

func TestTraceEvidenceBindImport(t *testing.T) {
	ctx := t.Context()
	tx, jobs, job, token := prepareRecoveryJob(t, 3, false)
	scope := TraceScope{UserID: job.UserID, ProjectID: job.ProjectID}
	if err := tx.Raw("SELECT UUID()").Row().Scan(&scope.SessionID); err != nil {
		t.Fatal(err)
	}
	start := trace.SessionStarted{Title: "source", Agent: "fixture", ImportJobID: &job.ID}
	denied := func(scope TraceScope, event trace.SessionStarted) {
		t.Helper()
		if err := CreateTraceSession(ctx, tx, scope, event); !errors.Is(err, ErrNotFound) {
			t.Fatalf("unauthorized import: %v", err)
		}
		if _, err := GetTraceSession(ctx, tx, scope); !errors.Is(err, ErrNotFound) {
			t.Fatalf("unexpected partial session: %v", err)
		}
	}
	denied(scope, start) // running
	if ok, err := jobs.CompleteJob(ctx, job.ID, token); err != nil || !ok {
		t.Fatalf("complete: %t, %v", ok, err)
	}
	denied(traceTestScope(t, tx), start) // different owner with a real project
	project := model.Project{Name: "second", UserID: scope.UserID}
	if err := CreateProject(ctx, tx, &project); err != nil {
		t.Fatal(err)
	}
	otherProject := scope
	otherProject.ProjectID = project.ID
	denied(otherProject, start)
	unknown := ^uint64(0)
	missing := start
	missing.ImportJobID = &unknown
	denied(scope, missing)

	if err := CreateTraceSession(ctx, tx, scope, start); err != nil {
		t.Fatal(err)
	}
	got, err := GetTraceSession(ctx, tx, scope)
	if err != nil || got.ImportJobID == nil || *got.ImportJobID != job.ID ||
		got.RevisionSHA == nil || *got.RevisionSHA != job.RevisionSHA {
		t.Fatalf("snapshot = %+v, err = %v", got, err)
	}
}
