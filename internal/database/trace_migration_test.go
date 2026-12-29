package database

import (
	"context"
	"database/sql"
	"fmt"
	"os"
	"slices"
	"testing"
)

// Keep an explicit inventory: deriving the expected tables from the database
// under test would silently accept a missing v1 table.
var v1SampleCounts = map[string]int{
	"users": 2, "projects": 2, "conversations": 2, "messages": 3,
	"tasks": 2, "task_status_audits": 2, "task_evidence": 2, "task_reviews": 2,
	"repositories": 1, "import_jobs": 2, "outbox_events": 2,
	"source_files": 1, "source_spans": 2,
}

var traceTables = []string{"trace_sessions", "trace_events"}

func TestTraceMigration(t *testing.T) {
	server := startMigrationMySQL(t)
	clean := newMigrationDB(t, server, "trace_clean")
	clean.migrate(t, 18, "up")
	checkTables(t, clean, true)
	for table := range v1SampleCounts {
		checkRows(t, clean.DB, table, 0)
	}
	traceDDL := make(map[string]string)
	for _, table := range traceTables {
		checkRows(t, clean.DB, table, 0)
		traceDDL[table] = tableDDL(t, clean.DB, table)
	}
	t.Log("empty installation: 13 v1 tables and 2 Trace tables, all empty")

	upgrade := newMigrationDB(t, server, "trace_upgrade")
	upgrade.migrate(t, 17, "goto", "17")
	checkTables(t, upgrade, false)
	fixture, err := os.ReadFile("testdata/trace_v17.sql")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := upgrade.ExecContext(t.Context(), string(fixture)); err != nil {
		t.Fatal(err)
	}
	before := make(map[string]tableSnapshot)
	var total int
	for table, count := range v1SampleCounts {
		checkRows(t, upgrade.DB, table, count)
		before[table] = snapshotTable(t, upgrade.DB, table)
		total += count
	}
	t.Logf("v17 samples: %d tables, %d rows", len(v1SampleCounts), total)

	upgrade.migrate(t, 18, "up", "1")
	checkTables(t, upgrade, true)
	checkTraceTables(t, upgrade, traceDDL)
	checkV1(t, upgrade.DB, before)

	// Exercise the FK dependency in down with actual Trace history tied to a
	// v1 task. Only the database created above ever receives a down command.
	if _, err := upgrade.ExecContext(t.Context(), `
		INSERT INTO trace_sessions (id, project_id, user_id, task_id, title, agent, last_seq)
		VALUES ('2c984039-656a-4483-b57b-26c137418ab9', 11, 1, 41, '复盘任务', 'codex', 1);
		INSERT INTO trace_events (session_id, seq, operation_id, v, type, payload)
		SELECT id, 1, 'start', 1, 'session.started',
		    JSON_OBJECT('title', title, 'agent', agent, 'task_id', task_id)
		FROM trace_sessions;`); err != nil {
		t.Fatal(err)
	}
	for _, table := range traceTables {
		checkRows(t, upgrade.DB, table, 1)
	}
	upgrade.migrate(t, 17, "down", "1")
	checkTables(t, upgrade, false)
	checkV1(t, upgrade.DB, before)

	upgrade.migrate(t, 18, "up", "1")
	checkTables(t, upgrade, true)
	checkTraceTables(t, upgrade, traceDDL)
	checkV1(t, upgrade.DB, before)

	t.Run("detect_changed_fields", func(t *testing.T) {
		checkFieldChanges(t, upgrade.DB, before)
	})
	// These checks insert rolled-back rows, which can advance AUTO_INCREMENT.
	// Run them only after all comparisons of SHOW CREATE TABLE are complete.
	t.Run("clean_constraints", func(t *testing.T) { verifyTraceSchema(t, clean.DB) })
	t.Run("upgraded_constraints", func(t *testing.T) { verifyTraceSchema(t, upgrade.DB) })
}

type snapshotReader interface {
	QueryContext(context.Context, string, ...any) (*sql.Rows, error)
	QueryRowContext(context.Context, string, ...any) *sql.Row
}

func tableDDL(t *testing.T, db snapshotReader, table string) string {
	t.Helper()
	var name, ddl string
	if err := db.QueryRowContext(t.Context(), "SHOW CREATE TABLE "+table).Scan(&name, &ddl); err != nil {
		t.Fatal(err)
	}
	return ddl
}

func checkTraceTables(t *testing.T, db migrationDB, clean map[string]string) {
	t.Helper()
	for _, table := range traceTables {
		checkRows(t, db.DB, table, 0)
		if tableDDL(t, db.DB, table) != clean[table] {
			t.Fatalf("%s: %s definition differs from clean install", db.name, table)
		}
	}
}

type tableSnapshot struct {
	ddl     string
	columns []string
	rows    [][]sql.NullString
}

func snapshotTable(t *testing.T, db snapshotReader, table string) tableSnapshot {
	t.Helper()
	snap := tableSnapshot{ddl: tableDDL(t, db, table)}
	// Every v1 table has a unique id. NullString distinguishes NULL from "",
	// and a Go string retains the exact bytes of a VARBINARY path.
	rows, err := db.QueryContext(t.Context(), "SELECT * FROM "+table+" ORDER BY id")
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	snap.columns, err = rows.Columns()
	if err != nil {
		t.Fatal(err)
	}
	args := make([]any, len(snap.columns))
	for rows.Next() {
		values := make([]sql.NullString, len(args))
		for i := range args {
			args[i] = &values[i]
		}
		if err := rows.Scan(args...); err != nil {
			t.Fatal(err)
		}
		snap.rows = append(snap.rows, values)
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
	return snap
}

func compareSnapshot(table string, before, after tableSnapshot) error {
	if before.ddl != after.ddl || !slices.Equal(before.columns, after.columns) {
		return fmt.Errorf("%s: table definition changed", table)
	}
	if len(before.rows) != len(after.rows) {
		return fmt.Errorf("%s: got %d rows, want %d", table, len(after.rows), len(before.rows))
	}
	for i, row := range before.rows {
		for j, value := range row {
			if value != after.rows[i][j] {
				return fmt.Errorf("%s: id=%s column=%s changed", table, row[0].String, before.columns[j])
			}
		}
	}
	return nil
}

func checkV1(t *testing.T, db *sql.DB, before map[string]tableSnapshot) {
	t.Helper()
	for table, snap := range before {
		if err := compareSnapshot(table, snap, snapshotTable(t, db, table)); err != nil {
			t.Fatal(err)
		}
	}
	t.Log("all v1 definitions, row counts and field values unchanged")
}

// Two updates that a COUNT(*) comparison alone would miss.
func checkFieldChanges(t *testing.T, db *sql.DB, before map[string]tableSnapshot) {
	t.Helper()
	tx, err := db.BeginTx(t.Context(), nil)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback()
	for _, tc := range []struct{ table, update, want string }{
		{"tasks", "UPDATE tasks SET version = 1, updated_at = updated_at WHERE id = 41",
			"tasks: id=41 column=version changed"},
		{"task_evidence", "UPDATE task_evidence SET text = NULL WHERE task_id = 42",
			"task_evidence: id=2 column=text changed"},
	} {
		if _, err := tx.ExecContext(t.Context(), tc.update); err != nil {
			t.Fatal(err)
		}
		diff := compareSnapshot(tc.table, before[tc.table], snapshotTable(t, tx, tc.table))
		if diff == nil || diff.Error() != tc.want {
			t.Fatalf("expected %q, got %v", tc.want, diff)
		}
		t.Logf("detected: %v", diff)
	}
	if err := tx.Rollback(); err != nil {
		t.Fatal(err)
	}
	checkV1(t, db, before)
}

func checkTables(t *testing.T, db migrationDB, withTrace bool) {
	t.Helper()
	want := []string{"schema_migrations"}
	for table := range v1SampleCounts {
		want = append(want, table)
	}
	if withTrace {
		want = append(want, traceTables...)
	}
	rows, err := db.QueryContext(t.Context(), "SHOW TABLES")
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	var got []string
	for rows.Next() {
		var name string
		if err := rows.Scan(&name); err != nil {
			t.Fatal(err)
		}
		got = append(got, name)
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
	slices.Sort(got)
	slices.Sort(want)
	if !slices.Equal(got, want) {
		t.Fatalf("%s tables = %v, want %v", db.name, got, want)
	}
}

func checkRows(t *testing.T, db *sql.DB, table string, want int) {
	t.Helper()
	var count int
	if err := db.QueryRowContext(t.Context(), "SELECT COUNT(*) FROM "+table).Scan(&count); err != nil {
		t.Fatal(err)
	}
	if count != want {
		t.Fatalf("%s: got %d rows, want %d", table, count, want)
	}
}
