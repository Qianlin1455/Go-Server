package database

import (
	"context"
	"fmt"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"GoServer/internal/trace"

	"github.com/go-sql-driver/mysql"
)

// Both backups must be usable, not just nonempty. Upgrade only the restored
// copy. This test never accepts a connection string or a caller-supplied name.
func TestTraceBackupRestore(t *testing.T) {
	server := startMigrationMySQL(t)
	source := newMigrationDB(t, server, "backup_source")
	source.migrate(t, 17, "goto", "17")
	fixture, err := os.ReadFile("testdata/trace_v17.sql")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := source.ExecContext(t.Context(), string(fixture)); err != nil {
		t.Fatal(err)
	}
	checkTables(t, source, false)
	before := make(map[string]tableSnapshot)
	for table, count := range v1SampleCounts {
		checkRows(t, source.DB, table, count)
		before[table] = snapshotTable(t, source.DB, table)
	}

	copy17 := restoreBackup(t, server, source, "backup_upgrade", 17)
	checkV1(t, copy17.DB, before)
	copy17.migrate(t, 18, "up", "1")
	checkTables(t, copy17, true)
	checkV1(t, copy17.DB, before)
	for _, table := range traceTables {
		checkRows(t, copy17.DB, table, 0)
	}

	// Link a complete event history to both a pre-upgrade business task and
	// its pinned source import. All data here is synthetic.
	if _, err := copy17.ExecContext(t.Context(), `
		INSERT INTO trace_sessions
		  (id, project_id, user_id, task_id, import_job_id, revision_sha, title, agent, last_seq, status, ended_at)
		SELECT '02e3ac14-71aa-4142-8086-99c754ce0cdc', project_id, user_id, 41, id, revision_sha,
		       '复核源码 🔎', 'fixture', 3, 'completed', UTC_TIMESTAMP(3)
		  FROM import_jobs WHERE id=61 AND status='succeeded';
		INSERT INTO trace_events (session_id, seq, operation_id, v, type, payload)
		SELECT id, 1, 'start', 1, 'session.started',
		       JSON_OBJECT('title', title, 'agent', agent, 'task_id', task_id, 'import_job_id', import_job_id)
		  FROM trace_sessions;
		INSERT INTO trace_events (session_id, seq, operation_id, v, type, payload)
		SELECT id, 2, 'read', 1, 'node.added',
		       JSON_OBJECT('id','file','parent_id','root','kind','file','label','读取',
		                   'path','demo/answer.go','action','read','line_start',2,'line_end',2)
		  FROM trace_sessions;
		INSERT INTO trace_events (session_id, seq, operation_id, v, type, payload)
		SELECT id, 3, 'finish', 1, 'session.finished',
		       JSON_OBJECT('outcome', status, 'summary','已核对第二行') FROM trace_sessions;
	`); err != nil {
		t.Fatal(err)
	}
	checkRows(t, copy17.DB, "trace_sessions", 1)
	checkRows(t, copy17.DB, "trace_events", 3)
	header := snapshotTable(t, copy17.DB, "trace_sessions")
	events := backupEvents(t, copy17)
	copy18 := restoreBackup(t, server, copy17, "backup_restore", 18)
	checkV1(t, copy18.DB, before)
	if err := compareSnapshot("trace_sessions", header, snapshotTable(t, copy18.DB, "trace_sessions")); err != nil {
		t.Fatal(err)
	}
	if tableDDL(t, copy17.DB, "trace_events") != tableDDL(t, copy18.DB, "trace_events") ||
		!slices.Equal(events, backupEvents(t, copy18)) {
		t.Fatal("restored events differ from the original version 18 backup")
	}
	// The original database remains the pre-upgrade reference throughout.
	checkTables(t, source, false)
	checkV1(t, source.DB, before)
	t.Log("v18 restore verified: 13 v1 tables (25 rows), 1 session, 3 events, replay completed")
}

// restoreBackup uses SQL clients with a temporary credentials file. Never use
// the host's default MySQL credentials or expose the password in command lines.
func restoreBackup(t *testing.T, server *mysql.Config, source migrationDB, destination string, version int) migrationDB {
	t.Helper()
	host, port, err := net.SplitHostPort(server.Addr)
	if err != nil || host != "127.0.0.1" {
		t.Fatal("expected a loopback-only temporary server")
	}
	dir := t.TempDir()
	options := filepath.Join(dir, "client.cnf")
	cfg := fmt.Sprintf("[client]\nprotocol=tcp\nhost=%s\nport=%s\nuser=%s\npassword=%s\ndefault-character-set=utf8mb4\n",
		host, port, server.User, server.Passwd)
	if err := os.WriteFile(options, []byte(cfg), 0600); err != nil {
		t.Fatal(err)
	}
	run := func(tool string, input *os.File, args ...string) {
		t.Helper()
		ctx, cancel := context.WithTimeout(t.Context(), time.Minute)
		defer cancel()
		cmd := exec.CommandContext(ctx, tool, append([]string{"--defaults-file=" + options}, args...)...)
		cmd.Dir = dir
		cmd.Env = append(os.Environ(), "MYSQL_TEST_LOGIN_FILE="+filepath.Join(dir, "unused-login.cnf"), "MYSQL_PWD=")
		if input != nil {
			cmd.Stdin = input
		}
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("%s: %v\n%s", tool, err, strings.ReplaceAll(string(out), server.Passwd, "***"))
		}
	}
	dump := filepath.Join(dir, "backup.sql")
	run("mysqldump", nil, "--single-transaction", "--quick", "--set-gtid-purged=OFF",
		"--no-tablespaces", "--skip-add-drop-table", "--hex-blob", "--result-file="+dump, source.name)
	file, err := os.Open(dump)
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	copyDB := newMigrationDB(t, server, destination)
	run("mysql", file, "--binary-mode", "--database="+copyDB.name)
	checkTables(t, copyDB, version == 18)
	checkRows(t, copyDB.DB, "schema_migrations", 1)
	var got int
	var dirty bool
	if err := copyDB.QueryRowContext(t.Context(), "SELECT version, dirty FROM schema_migrations").Scan(&got, &dirty); err != nil {
		t.Fatal(err)
	}
	if got != version || dirty || tableDDL(t, source.DB, "schema_migrations") != tableDDL(t, copyDB.DB, "schema_migrations") {
		t.Fatalf("unexpected migration metadata: version=%d dirty=%t", got, dirty)
	}
	t.Logf("%s backed up and restored to %s at clean version %d", source.name, copyDB.name, version)
	return copyDB
}

type backupEvent struct {
	SessionID   string
	Seq         uint64
	OperationID trace.OperationID
	Version     int
	Type        trace.EventType
	Payload     string
	CreatedAt   string
}

// trace_events has a composite key, unlike the v1 tables with an id column.
func backupEvents(t *testing.T, db migrationDB) []backupEvent {
	t.Helper()
	rows, err := db.QueryContext(t.Context(), "SELECT * FROM trace_events ORDER BY session_id, seq")
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	var events []trace.Event
	var stored []backupEvent
	for rows.Next() {
		var r backupEvent
		if err := rows.Scan(&r.SessionID, &r.Seq, &r.OperationID, &r.Version, &r.Type, &r.Payload, &r.CreatedAt); err != nil {
			t.Fatal(err)
		}
		event, err := trace.StoredEvent(r.Version, r.OperationID, r.Type, r.Payload)
		if err != nil || r.Seq != uint64(len(events)+1) {
			t.Fatalf("bad stored event %d: %v", r.Seq, err)
		}
		stored = append(stored, r)
		events = append(events, event)
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
	state, err := trace.Replay(events)
	if err != nil || state.Status != trace.SessionStatusCompleted || state.LastSeq != 3 ||
		state.TaskID == nil || *state.TaskID != 41 || state.ImportJobID == nil || *state.ImportJobID != 61 ||
		state.Nodes["file"].Path != "demo/answer.go" || state.Nodes["file"].LineStart != 2 {
		t.Fatalf("restored history failed replay: %v", err)
	}
	return stored
}
