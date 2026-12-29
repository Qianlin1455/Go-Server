package repository

import (
	"context"
	"time"

	"GoServer/internal/model"
	"GoServer/internal/trace"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

// TraceScope combines the authenticated user with both IDs from the request path.
type TraceScope struct {
	UserID    uint64
	ProjectID uint64
	SessionID string
}

func requireTraceTx(tx *gorm.DB) error {
	if tx == nil || tx.Statement == nil {
		return gorm.ErrInvalidTransaction
	}
	if _, ok := tx.Statement.ConnPool.(gorm.TxCommitter); !ok {
		return gorm.ErrInvalidTransaction
	}
	return nil
}

// CreateTraceSession creates the header only. The caller must append the start
// event in the same transaction. Both optional links must belong to the same
// owner and project. Copy the revision directly from the successful import.
func CreateTraceSession(ctx context.Context, tx *gorm.DB, scope TraceScope, start trace.SessionStarted) error {
	if err := requireTraceTx(tx); err != nil {
		return err
	}
	result := tx.WithContext(ctx).Exec(`INSERT INTO trace_sessions
		(id, project_id, user_id, task_id, import_job_id, revision_sha, title, agent, started_at, updated_at)
		SELECT ?, p.id, p.user_id, ?, j.id, j.revision_sha, ?, ?, UTC_TIMESTAMP(3), UTC_TIMESTAMP(3)
		FROM projects AS p
		LEFT JOIN import_jobs AS j ON j.id = ? AND j.project_id = p.id AND j.user_id = p.user_id
		    AND j.status = ? AND REGEXP_LIKE(j.revision_sha, '^[0-9a-fA-F]{40}$')
		WHERE p.id = ? AND p.user_id = ?
		  AND (? IS NULL OR j.id IS NOT NULL)
		  AND (? IS NULL OR EXISTS (
		      SELECT 1 FROM tasks AS t
		      WHERE t.id = ? AND t.user_id = p.user_id AND t.project_id = p.id
		  ))`, scope.SessionID, start.TaskID, start.Title, start.Agent,
		start.ImportJobID, model.ImportJobSucceeded, scope.ProjectID, scope.UserID,
		start.ImportJobID, start.TaskID, start.TaskID)
	if result.Error != nil {
		return databaseError(ctx, "create trace session", result.Error)
	}
	if result.RowsAffected == 0 {
		return ErrNotFound
	}
	return nil
}

func GetTraceSession(ctx context.Context, db *gorm.DB, scope TraceScope) (*model.TraceSession, error) {
	var session model.TraceSession
	err := db.WithContext(ctx).
		Where("id = ? AND project_id = ? AND user_id = ?", scope.SessionID, scope.ProjectID, scope.UserID).
		Take(&session).Error
	if err != nil {
		return nil, databaseError(ctx, "get trace session", err)
	}
	return &session, nil
}

// GetTraceSessionForUpdate holds the row lock until the caller commits or rolls back.
func GetTraceSessionForUpdate(ctx context.Context, tx *gorm.DB, scope TraceScope) (*model.TraceSession, error) {
	if err := requireTraceTx(tx); err != nil {
		return nil, err
	}
	return GetTraceSession(ctx, tx.Clauses(clause.Locking{Strength: "UPDATE"}), scope)
}

type TraceSessionCursor struct {
	UpdatedAt time.Time
	ID        string
}

type TraceSessionPage struct {
	Sessions []model.TraceSession
	Next     *TraceSessionCursor
}

// ListTraceSessions uses the session ID to break ties at millisecond precision.
func ListTraceSessions(ctx context.Context, db *gorm.DB, userID, projectID uint64,
	taskID *uint64, before *TraceSessionCursor, limit int,
) (*TraceSessionPage, error) {
	if limit < 1 || limit > 100 || (before != nil && (before.UpdatedAt.IsZero() || before.ID == "")) {
		return nil, ErrInvalidPagination
	}
	q := db.WithContext(ctx).Where("project_id = ? AND user_id = ?", projectID, userID)
	if taskID != nil {
		q = q.Where("task_id = ?", *taskID)
	}
	if before != nil {
		q = q.Where("(updated_at < ? OR (updated_at = ? AND id < ?))", before.UpdatedAt, before.UpdatedAt, before.ID)
	}
	var page TraceSessionPage
	err := q.Order("updated_at DESC, id DESC").Limit(limit + 1).Find(&page.Sessions).Error
	if err != nil {
		return nil, databaseError(ctx, "list trace sessions", err)
	}
	if len(page.Sessions) > limit {
		page.Sessions = page.Sessions[:limit]
		last := page.Sessions[limit-1]
		page.Next = &TraceSessionCursor{UpdatedAt: last.UpdatedAt, ID: last.ID}
	}
	return &page, nil
}
