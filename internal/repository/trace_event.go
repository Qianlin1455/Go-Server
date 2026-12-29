package repository

import (
	"context"
	"encoding/json/v2"
	"errors"
	"fmt"

	"GoServer/internal/model"
	"GoServer/internal/trace"

	"gorm.io/gorm"
)

var ErrTraceProgressConflict = errors.New("trace session is closed or sequence is stale")

// GetTraceEventByOperation also finds retries after a session has finished.
// The caller compares the stored content with the submitted event.
func GetTraceEventByOperation(ctx context.Context, db *gorm.DB, scope TraceScope, op trace.OperationID) (*model.TraceEvent, error) {
	var event model.TraceEvent
	err := db.WithContext(ctx).
		Joins("JOIN trace_sessions AS s ON s.id = trace_events.session_id").
		Where("s.id = ? AND s.project_id = ? AND s.user_id = ?", scope.SessionID, scope.ProjectID, scope.UserID).
		Where("trace_events.operation_id = ?", op).
		Take(&event).Error
	if err != nil {
		return nil, databaseError(ctx, "get trace operation", err)
	}
	return &event, nil
}

// AppendTraceEvent persists one validated event and its resulting progress.
// Pass LastSeq and Status from Apply. Return any error to Transaction so both
// statements roll back together. Never allocate a sequence with MAX(seq).
func AppendTraceEvent(ctx context.Context, tx *gorm.DB, scope TraceScope, seq uint64, event trace.Event, status trace.SessionStatus) error {
	if err := requireTraceTx(tx); err != nil {
		return err
	}
	if seq == 0 {
		return ErrTraceProgressConflict
	}
	payload, err := json.Marshal(event.Payload)
	if err != nil {
		return fmt.Errorf("marshal trace payload: %w", err)
	}
	// A scoped insert cannot attach an event to someone else's session.
	result := tx.WithContext(ctx).Exec(`INSERT INTO trace_events
		(session_id, seq, operation_id, v, type, payload, created_at)
		SELECT id, ?, ?, ?, ?, ?, UTC_TIMESTAMP(3) FROM trace_sessions
		WHERE id = ? AND project_id = ? AND user_id = ?`,
		seq, event.OperationID, event.Version, event.Type, string(payload),
		scope.SessionID, scope.ProjectID, scope.UserID)
	if result.Error != nil {
		return databaseError(ctx, "append trace event", result.Error)
	}
	if result.RowsAffected == 0 {
		return ErrNotFound
	}
	return advanceTraceSession(ctx, tx, scope, seq, status)
}

// A stale writer must not skip a sequence or reopen a finished session.
func advanceTraceSession(ctx context.Context, tx *gorm.DB, scope TraceScope, seq uint64, status trace.SessionStatus) error {
	result := tx.WithContext(ctx).Exec(`UPDATE trace_sessions
		SET last_seq = ?, status = ?, updated_at = UTC_TIMESTAMP(3),
		    ended_at = IF(? = 'running', NULL, UTC_TIMESTAMP(3))
		WHERE id = ? AND project_id = ? AND user_id = ?
		  AND last_seq = ? AND status = 'running'`,
		seq, status, status, scope.SessionID, scope.ProjectID, scope.UserID, seq-1)
	if result.Error != nil {
		return databaseError(ctx, "advance trace session", result.Error)
	}
	if result.RowsAffected != 1 {
		return ErrTraceProgressConflict
	}
	return nil
}

type TraceEventPage struct {
	Events  []model.TraceEvent
	LastSeq uint64
	HasMore bool
}

// ListTraceEvents pins this page to the authorized session's committed upper
// bound. For a multi-page replay, pass the same repeatable-read transaction.
func ListTraceEvents(ctx context.Context, db *gorm.DB, scope TraceScope, after uint64, limit int) (*TraceEventPage, error) {
	if limit < 1 || limit > 200 {
		return nil, ErrInvalidPagination
	}
	session, err := GetTraceSession(ctx, db, scope)
	if err != nil {
		return nil, err
	}
	page := TraceEventPage{LastSeq: session.LastSeq, Events: []model.TraceEvent{}}
	if after >= page.LastSeq {
		return &page, nil
	}
	remaining := page.LastSeq - after
	count := min(remaining, uint64(limit))
	err = db.WithContext(ctx).
		Where("session_id = ? AND seq > ? AND seq <= ?", scope.SessionID, after, page.LastSeq).
		Order("seq ASC").Limit(int(count)).Find(&page.Events).Error
	if err != nil {
		return nil, databaseError(ctx, "list trace events", err)
	}
	// Never tell a consumer to advance past a missing event.
	if len(page.Events) != int(count) {
		return nil, fmt.Errorf("%w: expected %d trace events after %d, got %d", ErrStorage, count, after, len(page.Events))
	}
	for i, event := range page.Events {
		if event.Seq != after+uint64(i)+1 {
			return nil, fmt.Errorf("%w: gap before trace event %d", ErrStorage, event.Seq)
		}
	}
	page.HasMore = remaining > count
	return &page, nil
}
