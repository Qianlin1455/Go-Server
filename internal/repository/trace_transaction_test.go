package repository

import (
	"context"
	"database/sql"
	"errors"
	"testing"
	"time"

	"GoServer/internal/trace"

	"github.com/go-sql-driver/mysql"
	"gorm.io/gorm"
)

// Unlike setupTestTx, this fixture must be visible to separate connections.
func committedTrace(t *testing.T, db *gorm.DB) TraceScope {
	t.Helper()
	var scope TraceScope
	err := Transaction(t.Context(), db, func(tx *gorm.DB) error {
		scope = traceTestScope(t, tx)
		startTrace(t, tx, scope, trace.SessionStarted{Title: "transaction", Agent: "codex"})
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		for _, row := range []struct {
			query string
			id    any
		}{
			{"DELETE FROM trace_events WHERE session_id = ?", scope.SessionID},
			{"DELETE FROM trace_sessions WHERE id = ?", scope.SessionID},
			{"DELETE FROM projects WHERE id = ?", scope.ProjectID},
			{"DELETE FROM users WHERE id = ?", scope.UserID},
		} {
			if err := db.WithContext(ctx).Exec(row.query, row.id).Error; err != nil {
				t.Errorf("cleanup: %v", err)
			}
		}
	})
	return scope
}

func traceFinish() trace.Event {
	return trace.Event{Version: 1, OperationID: "finish", Type: trace.EventSessionFinished,
		Payload: trace.SessionFinished{Outcome: trace.SessionStatusCompleted, Summary: "完成"}}
}

func TestTraceTransactionIsolation(t *testing.T) {
	db := setupTestDB(t)
	scope := committedTrace(t, db)
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	reader := db.WithContext(ctx).Begin(&sql.TxOptions{Isolation: sql.LevelRepeatableRead, ReadOnly: true})
	if reader.Error != nil {
		t.Fatal(reader.Error)
	}
	defer reader.Rollback()
	checkPage := func(conn *gorm.DB, last uint64) {
		t.Helper()
		page, err := ListTraceEvents(ctx, conn, scope, 0, 10)
		if err != nil || page.LastSeq != last || len(page.Events) != int(last) || page.HasMore {
			t.Fatalf("want progress and event count %d, got %+v, %v", last, page, err)
		}
	}
	checkPage(reader, 1)

	// NOWAIT distinguishes a held row lock from a slow query without sleeps.
	probe := func() error {
		return Transaction(ctx, db, func(other *gorm.DB) error {
			var id string
			return other.Raw("SELECT id FROM trace_sessions WHERE id = ? FOR UPDATE NOWAIT", scope.SessionID).
				Row().Scan(&id)
		})
	}
	err := Transaction(ctx, db, func(tx *gorm.DB) error {
		current, err := GetTraceSessionForUpdate(ctx, tx, scope)
		if err != nil {
			return err
		}
		var lockErr *mysql.MySQLError
		if err := probe(); !errors.As(err, &lockErr) || lockErr.Number != 3572 {
			t.Fatalf("second writer did not encounter a lock: %v", err)
		}
		if err := AppendTraceEvent(ctx, tx, scope, current.LastSeq+1, traceFinish(), trace.SessionStatusCompleted); err != nil {
			return err
		}
		checkPage(tx, 2)
		checkPage(db, 1)
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := probe(); err != nil {
		t.Fatalf("lock still held after commit: %v", err)
	}
	checkPage(reader, 1)
	checkPage(db, 2)
}

func TestTraceTransactionRollback(t *testing.T) {
	ctx, db := t.Context(), setupTestDB(t)
	scope := committedTrace(t, db)
	finish := traceFinish()
	stop := errors.New("abort after both statements")
	for _, tc := range []struct {
		name string
		seq  uint64
		want error
	}{
		{"gap", 3, ErrTraceProgressConflict},
		{"abort", 2, stop},
	} {
		t.Run(tc.name, func(t *testing.T) {
			err := Transaction(ctx, db, func(tx *gorm.DB) error {
				if _, err := GetTraceSessionForUpdate(ctx, tx, scope); err != nil {
					return err
				}
				if err := AppendTraceEvent(ctx, tx, scope, tc.seq, finish, trace.SessionStatusCompleted); err != nil {
					return err
				}
				return stop
			})
			if !errors.Is(err, tc.want) {
				t.Fatalf("expected %v, got %v", tc.want, err)
			}
			if _, err := GetTraceEventByOperation(ctx, db, scope, finish.OperationID); !errors.Is(err, ErrNotFound) {
				t.Fatalf("operation survived rollback: %v", err)
			}
			got, err := GetTraceSession(ctx, db, scope)
			if err != nil || got.LastSeq != 1 || got.Status != trace.SessionStatusRunning || got.EndedAt != nil {
				t.Fatalf("changed after rollback: %+v, %v", got, err)
			}
		})
	}
	if err := Transaction(ctx, db, func(tx *gorm.DB) error {
		return AppendTraceEvent(ctx, tx, scope, 2, finish, trace.SessionStatusCompleted)
	}); err != nil {
		t.Fatalf("reuse rolled-back sequence: %v", err)
	}
	finish.OperationID = "another"
	err := Transaction(ctx, db, func(tx *gorm.DB) error {
		return AppendTraceEvent(ctx, tx, scope, 3, finish, trace.SessionStatusCompleted)
	})
	if !errors.Is(err, ErrTraceProgressConflict) {
		t.Fatalf("append after finish: %v", err)
	}
	if _, err := GetTraceEventByOperation(ctx, db, scope, finish.OperationID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("extra event after finish: %v", err)
	}
}
