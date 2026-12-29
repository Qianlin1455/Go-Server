package database

import (
	"encoding/json/v2"
	"fmt"
	"slices"
	"strings"
	"testing"
	"time"

	"GoServer/internal/model"
	"GoServer/internal/repository"
	"GoServer/internal/trace/tracetest"

	"gorm.io/driver/mysql"
	"gorm.io/gorm"
)

// TestTraceQueryPlans captures the queries issued by the repository, including
// their bound arguments. No index hints or hand-written copies of SELECTs.
func TestTraceQueryPlans(t *testing.T) {
	server := startMigrationMySQL(t)
	server.ParseTime = true
	raw := newMigrationDB(t, server, "trace_plan")
	raw.migrate(t, 18, "up")
	db, err := gorm.Open(mysql.New(mysql.Config{Conn: raw.DB}), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	scope := seedTracePlans(t, db)
	ctx := t.Context()
	var query string
	var args []any
	err = db.Callback().Query().After("gorm:query").Register("test:observe_plan", func(tx *gorm.DB) {
		query = tx.Statement.SQL.String()
		args = slices.Clone(tx.Statement.Vars)
	})
	if err != nil {
		t.Fatal(err)
	}
	explain := func(name, table, want string) {
		t.Helper()
		var plan []struct {
			Table, Type, Key, Extra string
			Rows                    int
		}
		if err := db.Raw("EXPLAIN "+query, args...).Scan(&plan).Error; err != nil {
			t.Fatal(err)
		}
		var found bool
		for _, row := range plan {
			t.Logf("%s table=%s type=%s key=%s estimated_rows=%d extra=%s", name, row.Table, row.Type, row.Key, row.Rows, row.Extra)
			if row.Type == "ALL" || strings.Contains(row.Extra, "filesort") {
				t.Errorf("unexpected scan or sort for %s", query)
			}
			found = found || row.Table == table && row.Key == want
		}
		if !found {
			t.Fatalf("missing index %s on %s: %s", want, table, query)
		}
	}
	for _, after := range []uint64{0, 4900} {
		name := fmt.Sprintf("events_after_%d", after)
		read := func() {
			page, err := repository.ListTraceEvents(ctx, db, scope, after, 100)
			if err != nil || len(page.Events) != 100 || page.Events[99].Seq != after+100 {
				t.Fatalf("%s: %v", name, err)
			}
		}
		read()
		explain(name, "trace_events", "PRIMARY")
		timeTraceReads(t, name, read)
	}
	var cursor *repository.TraceSessionCursor
	for _, name := range []string{"sessions_first", "sessions_next"} {
		var page *repository.TraceSessionPage
		read := func() {
			page, err = repository.ListTraceSessions(ctx, db, scope.UserID, scope.ProjectID, nil, cursor, 20)
			if err != nil || len(page.Sessions) != 20 || page.Next == nil {
				t.Fatalf("%s: %v", name, err)
			}
		}
		read()
		explain(name, "trace_sessions", "idx_trace_sessions_project_user_updated_id")
		timeTraceReads(t, name, read)
		cursor = page.Next
	}
	event, err := repository.GetTraceEventByOperation(ctx, db, scope, "bench-004901")
	if err != nil || event.Seq != 4901 {
		t.Fatalf("retry: %v", err)
	}
	explain("retry", "trace_events", "uk_trace_events_session_operation")
}

func timeTraceReads(t *testing.T, name string, read func()) {
	durations := make([]time.Duration, 100)
	for i := range durations {
		start := time.Now()
		read()
		durations[i] = time.Since(start)
	}
	slices.Sort(durations)
	t.Logf("%s n=100 p50=%s p95=%s", name, durations[49], durations[94])
}

func seedTracePlans(t *testing.T, db *gorm.DB) repository.TraceScope {
	t.Helper()
	must := func(r *gorm.DB) {
		if r.Error != nil {
			t.Fatal(r.Error)
		}
	}
	must(db.Exec("INSERT INTO users (username,email,password_hash) VALUES ('bench','bench@example.invalid','fixture')"))
	var sessions []model.TraceSession
	start := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	for project := uint64(1); project <= 8; project++ {
		must(db.Exec("INSERT INTO projects (user_id,name) VALUES (1,?)", fmt.Sprintf("project-%d", project)))
		for i := range 500 {
			sessions = append(sessions, model.TraceSession{
				ID:        fmt.Sprintf("00000000-0000-4000-8000-%012d", len(sessions)+1),
				ProjectID: project, UserID: 1, Title: "调查调用链", Agent: "benchmark",
				Status: "running", LastSeq: 1, StartedAt: start, UpdatedAt: start.Add(time.Duration(i/3) * time.Millisecond),
			})
		}
	}
	end := start.Add(time.Second)
	sessions[0].LastSeq, sessions[0].Status, sessions[0].UpdatedAt, sessions[0].EndedAt = 5000, "completed", end, &end
	must(db.CreateInBatches(&sessions, 200))
	scope := repository.TraceScope{UserID: 1, ProjectID: 1, SessionID: sessions[0].ID}
	var rows []model.TraceEvent
	for i, e := range tracetest.History(5000) {
		body, err := json.Marshal(e.Payload)
		if err != nil {
			t.Fatal(err)
		}
		rows = append(rows, model.TraceEvent{SessionID: scope.SessionID, Seq: uint64(i + 1), OperationID: e.OperationID,
			Version: e.Version, Type: e.Type, Payload: string(body), CreatedAt: start})
	}
	must(db.CreateInBatches(&rows, 200))
	must(db.Exec(`INSERT INTO trace_events (session_id,seq,operation_id,v,type,payload,created_at)
		SELECT id,1,'bench-000001',1,'session.started',?,updated_at FROM trace_sessions WHERE id<>?`, rows[0].Payload, scope.SessionID))
	must(db.Exec("ANALYZE TABLE trace_sessions, trace_events"))
	return scope
}
