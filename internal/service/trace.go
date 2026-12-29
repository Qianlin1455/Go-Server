package service

import (
	"context"
	"errors"
	"reflect"

	"GoServer/internal/model"
	"GoServer/internal/repository"
	"GoServer/internal/trace"

	"gorm.io/gorm"
	"gorm.io/gorm/logger"
)

var (
	ErrTraceOperationConflict = errors.New("different operation already committed")
	ErrTraceReadOnly          = errors.New("project is read-only")
)

type TraceService struct{ db *gorm.DB }

func NewTraceService(db *gorm.DB) *TraceService {
	// SQL errors from a trace insert can otherwise log the entire report.
	return &TraceService{db: db.Session(&gorm.Session{Logger: logger.Discard})}
}

type TraceReceipt struct {
	Seq       uint64              `json:"seq,string"`
	LastSeq   uint64              `json:"last_seq,string"`
	Status    trace.SessionStatus `json:"status"`
	Duplicate bool                `json:"duplicate"`
}

// Record accepts the typed output of DecodeEvent. Return a receipt only after
// commit, even if every statement in the callback succeeded.
func (s *TraceService) Record(ctx context.Context, scope repository.TraceScope, e trace.Event) (TraceReceipt, error) {
	var receipt TraceReceipt
	err := repository.Transaction(ctx, s.db, func(tx *gorm.DB) error {
		create := e.Type == trace.EventSessionStarted
		// Serialize creations for a project even before the session row
		// exists. Appends to distinct sessions can share the project lock.
		lock := repository.GetProjectForShare
		if create {
			lock = repository.GetProjectForUpdate
		}
		project, err := lock(ctx, tx, scope.UserID, scope.ProjectID)
		if err != nil {
			return err
		}
		if project.Status != model.ProjectStatusActive {
			return ErrTraceReadOnly
		}
		lookup := repository.GetTraceSessionForUpdate
		if create {
			lookup = repository.GetTraceSession
		}
		session, err := lookup(ctx, tx, scope)
		if create && errors.Is(err, repository.ErrNotFound) {
			start, ok := e.Payload.(trace.SessionStarted)
			if !ok {
				return trace.ErrInvalidEvent
			}
			st, err := trace.Apply(trace.SessionState{}, e)
			if err != nil {
				return err
			}
			if err = repository.CreateTraceSession(ctx, tx, scope, start); err != nil {
				// A UUID outside this scope may exist. Never reveal its owner.
				if errors.Is(err, repository.ErrAlreadyExists) {
					return repository.ErrNotFound
				}
				return err
			}
			receipt = TraceReceipt{Seq: 1, LastSeq: 1, Status: st.Status}
			return repository.AppendTraceEvent(ctx, tx, scope, 1, e, st.Status)
		}
		if err != nil {
			return err
		}

		old, err := repository.GetTraceEventByOperation(ctx, tx, scope, e.OperationID)
		if err == nil {
			stored, err := decodeTraceRow(*old)
			if err != nil {
				return err
			}
			if !reflect.DeepEqual(stored, e) {
				return ErrTraceOperationConflict
			}
			receipt = TraceReceipt{Seq: old.Seq, LastSeq: session.LastSeq, Status: session.Status, Duplicate: true}
			return nil
		}
		if !errors.Is(err, repository.ErrNotFound) {
			return err
		}
		if create {
			return ErrTraceOperationConflict
		}
		if session.Status != trace.SessionStatusRunning {
			return trace.ErrSessionClosed
		}
		st, err := replayTrace(ctx, tx, scope, session)
		if err != nil {
			return err
		}
		next, err := trace.Apply(st, e)
		if err != nil {
			return err
		}
		receipt = TraceReceipt{Seq: next.LastSeq, LastSeq: next.LastSeq, Status: next.Status}
		return repository.AppendTraceEvent(ctx, tx, scope, next.LastSeq, e, next.Status)
	})
	if err != nil {
		return TraceReceipt{}, err
	}
	return receipt, nil
}

func decodeTraceRow(row model.TraceEvent) (trace.Event, error) {
	event, err := trace.StoredEvent(row.Version, row.OperationID, row.Type, row.Payload)
	if err != nil {
		return trace.Event{}, repository.ErrStorage
	}
	return event, nil
}

func replayTrace(ctx context.Context, tx *gorm.DB, scope repository.TraceScope, session *model.TraceSession) (trace.SessionState, error) {
	defer timeTraceReplay(ctx)()
	events := make([]trace.Event, 0, min(session.LastSeq, 5000))
	for uint64(len(events)) < session.LastSeq {
		page, err := repository.ListTraceEvents(ctx, tx, scope, uint64(len(events)), 200)
		if err != nil {
			return trace.SessionState{}, err
		}
		if page.LastSeq != session.LastSeq {
			return trace.SessionState{}, repository.ErrStorage
		}
		for _, row := range page.Events {
			ev, err := decodeTraceRow(row)
			if err != nil {
				return trace.SessionState{}, err
			}
			events = append(events, ev)
		}
	}
	st, err := trace.Replay(events)
	if err != nil || st.LastSeq != session.LastSeq || st.Status != session.Status {
		return trace.SessionState{}, repository.ErrStorage
	}
	return st, nil
}

func (s *TraceService) Sessions(ctx context.Context, scope repository.TraceScope, task *uint64, before *repository.TraceSessionCursor, limit int) (*repository.TraceSessionPage, error) {
	if _, err := repository.GetProjectByID(ctx, s.db, scope.UserID, scope.ProjectID); err != nil {
		return nil, err
	}
	return repository.ListTraceSessions(ctx, s.db, scope.UserID, scope.ProjectID, task, before, limit)
}

func (s *TraceService) Session(ctx context.Context, scope repository.TraceScope) (*model.TraceSession, error) {
	return repository.GetTraceSession(ctx, s.db, scope)
}

// Events returns status and events from the same read snapshot.
func (s *TraceService) Events(ctx context.Context, scope repository.TraceScope, after uint64, limit int) (*repository.TraceEventPage, trace.SessionStatus, error) {
	var page *repository.TraceEventPage
	var status trace.SessionStatus
	err := repository.Transaction(ctx, s.db, func(tx *gorm.DB) error {
		header, err := repository.GetTraceSession(ctx, tx, scope)
		if err != nil {
			return err
		}
		if after > header.LastSeq {
			return repository.ErrInvalidPagination
		}
		status = header.Status
		page, err = repository.ListTraceEvents(ctx, tx, scope, after, limit)
		return err
	})
	if err != nil {
		return nil, "", err
	}
	return page, status, nil
}

func (s *TraceService) Graph(ctx context.Context, scope repository.TraceScope) (trace.SessionState, error) {
	var graph trace.SessionState
	err := repository.Transaction(ctx, s.db, func(tx *gorm.DB) error {
		session, err := repository.GetTraceSession(ctx, tx, scope)
		if err != nil {
			return err
		}
		graph, err = replayTrace(ctx, tx, scope, session)
		return err
	})
	if err != nil {
		return trace.SessionState{}, err
	}
	return graph, nil
}
