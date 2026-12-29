package service

import (
	"errors"
	"fmt"
	"os"
	"strings"
	"sync"
	"testing"

	"GoServer/internal/repository"
	"GoServer/internal/trace"
	"GoServer/internal/trace/tracetest"

	driver "github.com/go-sql-driver/mysql"
	"gorm.io/driver/mysql"
	"gorm.io/gorm"
)

// Multiple connections must see the fixture. Limit cleanup to this run's IDs.
func traceConnections(t *testing.T) (*gorm.DB, repository.TraceScope) {
	t.Helper()
	cfg, err := driver.ParseDSN(os.Getenv("TEST_MYSQL_DSN"))
	if err != nil || cfg.DBName != "go_server_test" {
		t.Fatal("requires isolated go_server_test")
	}
	db, err := gorm.Open(mysql.Open(cfg.FormatDSN()), &gorm.Config{TranslateError: true})
	if err != nil {
		t.Fatal(err)
	}
	pool, err := db.DB()
	if err != nil {
		t.Fatal(err)
	}
	pool.SetMaxOpenConns(10)
	t.Cleanup(func() { pool.Close() })
	scope := traceFixture(t, db)
	t.Cleanup(func() {
		for _, item := range []struct {
			sql string
			id  any
		}{
			{"DELETE FROM trace_events WHERE session_id=?", scope.SessionID},
			{"DELETE FROM trace_sessions WHERE id=?", scope.SessionID},
			{"DELETE FROM projects WHERE id=?", scope.ProjectID},
			{"DELETE FROM users WHERE id=?", scope.UserID},
		} {
			if err := db.Exec(item.sql, item.id).Error; err != nil {
				t.Error(err)
			}
		}
	})
	return db, scope
}

func traceIndependent(i int) trace.Event {
	id := fmt.Sprintf("node-%d", i)
	return trace.Event{Version: 1, Type: trace.EventNodeAdded, OperationID: trace.OperationID(id),
		Payload: trace.NodeAdded{ID: trace.NodeID(id), Kind: "feature", ParentID: "root", Label: id}}
}

func TestTraceConcurrentWriters(t *testing.T) {
	for _, same := range []bool{true, false} {
		t.Run(fmt.Sprintf("same_operation_%v", same), func(t *testing.T) {
			db, scope := traceConnections(t)
			svc := NewTraceService(db)
			race := func(n int, build func(int) trace.Event, first, unique int) {
				t.Helper()
				var wg sync.WaitGroup
				start := make(chan struct{})
				receipts := make([]TraceReceipt, n)
				for i := range n {
					wg.Go(func() {
						<-start
						ack, err := svc.Record(t.Context(), scope, build(i))
						if err != nil {
							t.Errorf("writer %d: %v", i, err)
							return
						}
						receipts[i] = ack
					})
				}
				close(start)
				wg.Wait()
				counts := map[uint64]int{}
				committed := 0
				for _, r := range receipts {
					counts[r.Seq]++
					if !r.Duplicate {
						committed++
					}
				}
				if committed != unique || len(counts) != unique {
					t.Fatalf("commits=%d seq=%v", committed, counts)
				}
				for i := range unique {
					if counts[uint64(first+i)] == 0 {
						t.Fatalf("gap at %d", first+i)
					}
				}
			}
			race(20, func(int) trace.Event { return tracetest.History(2)[0] }, 1, 1)
			n := 50
			if same {
				n = 1
				race(20, func(int) trace.Event { return traceIndependent(1) }, 2, 1)
			} else {
				race(n, traceIndependent, 2, n)
			}
			st, err := svc.Graph(t.Context(), scope)
			if err != nil || st.LastSeq != uint64(n+1) || len(st.Nodes) != n+1 {
				t.Fatalf("seq=%d nodes=%d err=%v", st.LastSeq, len(st.Nodes), err)
			}
		})
	}
}

func TestTraceFailureAndLostReceipt(t *testing.T) {
	db, scope := traceConnections(t)
	ctx, svc := t.Context(), NewTraceService(db)
	if _, err := svc.Record(ctx, scope, tracetest.History(2)[0]); err != nil {
		t.Fatal(err)
	}
	// Fail after INSERT has run, before the cursor update. Only the isolated
	// test DB has this callback, production code has no fault switch.
	injected := errors.New("injected write failure")
	fired := false
	err := db.Callback().Raw().After("gorm:raw").Register("test:after_trace_insert", func(tx *gorm.DB) {
		if !fired && tx.RowsAffected == 1 && strings.HasPrefix(tx.Statement.SQL.String(), "INSERT INTO trace_events") {
			fired = true
			tx.AddError(injected)
		}
	})
	if err != nil {
		t.Fatal(err)
	}
	e := traceIndependent(1)
	if ack, err := svc.Record(ctx, scope, e); !fired || !errors.Is(err, injected) || ack != (TraceReceipt{}) {
		t.Fatalf("rollback %+v %v", ack, err)
	}
	if _, err := repository.GetTraceEventByOperation(ctx, db, scope, e.OperationID); !errors.Is(err, repository.ErrNotFound) {
		t.Fatalf("insert survived: %v", err)
	}
	if session, err := svc.Session(ctx, scope); err != nil || session.LastSeq != 1 {
		t.Fatalf("session: %+v %v", session, err)
	}
	if _, err := svc.Record(ctx, scope, e); err != nil {
		t.Fatal(err)
	} // discard committed receipt
	ack, err := NewTraceService(db).Record(ctx, scope, e)
	if err != nil || !ack.Duplicate || ack.Seq != 2 || ack.LastSeq != 2 {
		t.Fatalf("retry: %+v %v", ack, err)
	}
}
