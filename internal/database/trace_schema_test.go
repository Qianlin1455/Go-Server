package database

import (
	"database/sql"
	"errors"
	"os"
	"strings"
	"testing"

	"github.com/go-sql-driver/mysql"
)

// Run against a migrated test database. No DDL or committed fixtures here.
func TestTraceSchema(t *testing.T) {
	dsn := os.Getenv("TEST_MYSQL_DSN")
	if dsn == "" {
		t.Skip("set TEST_MYSQL_DSN to run the MySQL schema checks")
	}
	cfg, err := mysql.ParseDSN(dsn)
	if err != nil || cfg.DBName != "go_server_test" {
		t.Fatal("TEST_MYSQL_DSN must point to go_server_test")
	}
	db, err := sql.Open("mysql", dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	verifyTraceSchema(t, db)
}

func verifyTraceSchema(t *testing.T, db *sql.DB) {
	t.Helper()
	tx, err := db.BeginTx(t.Context(), nil)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback()

	exec := func(query string, args ...any) int64 {
		t.Helper()
		result, err := tx.Exec(query, args...)
		if err != nil {
			t.Fatal(err)
		}
		id, err := result.LastInsertId()
		if err != nil {
			t.Fatal(err)
		}
		return id
	}
	reject := func(name string, code uint16, query string, args ...any) {
		t.Run(name, func(t *testing.T) {
			_, err := tx.Exec(query, args...)
			var dbErr *mysql.MySQLError
			if !errors.As(err, &dbErr) || dbErr.Number != code {
				t.Fatalf("want MySQL error %d, got %v", code, err)
			}
		})
	}

	const newUser = `INSERT INTO users (username, email, password_hash)
		VALUES (UUID(), CONCAT(UUID(), '@example.test'), 'unused')`
	const newProject = `INSERT INTO projects (user_id, name) VALUES (?, 'trace')`
	const newTask = `INSERT INTO tasks (project_id, user_id, title) VALUES (?, ?, 'trace')`
	owner, other := exec(newUser), exec(newUser)
	project, otherProject := exec(newProject, owner), exec(newProject, other)
	task, otherTask := exec(newTask, project, owner), exec(newTask, otherProject, other)

	var sid, second, missing string
	if err := tx.QueryRow("SELECT UUID(), UUID(), UUID()").Scan(&sid, &second, &missing); err != nil {
		t.Fatal(err)
	}
	const session = `INSERT INTO trace_sessions (id, project_id, user_id, task_id, title, agent)
		VALUES (?, ?, ?, ?, '源码调查', 'codex')`
	const (
		duplicate     = 1062
		referenced    = 1451
		missingParent = 1452
		checkFailed   = 3819
	)
	reject("wrong_project_owner", missingParent, session, sid, project, other, nil)
	reject("wrong_task_owner", missingParent, session, sid, project, owner, otherTask)
	reject("invalid_uuid", checkFailed, session, "invalid", project, owner, nil)
	exec(session, sid, project, owner, task)
	exec(session, second, project, owner, nil)
	var status string
	var seq uint64
	if err := tx.QueryRow("SELECT status, last_seq FROM trace_sessions WHERE id = ?", sid).
		Scan(&status, &seq); err != nil || status != "running" || seq != 0 {
		t.Fatalf("new session: status=%q, last_seq=%d, err=%v", status, seq, err)
	}
	for name, update := range map[string]string{
		"unknown_status":      "status = 'done'",
		"finish_without_time": "status = 'completed'",
		"finish_before_start": "status = 'failed', ended_at = started_at - INTERVAL 1 SECOND",
		"running_with_end":    "ended_at = started_at",
		"sha_without_job":     "revision_sha = REPEAT('a', 40)",
		"blank_title":         "title = ' '",
		"blank_agent":         "agent = ''",
	} {
		reject(name, checkFailed, "UPDATE trace_sessions SET "+update+" WHERE id = ?", sid)
	}

	repo := exec(`INSERT INTO repositories (project_id, owner, repo, default_branch, last_sha)
		VALUES (?, 'example', 'trace', 'main', REPEAT('a', 40))`, project)
	job := exec(`INSERT INTO import_jobs (user_id, project_id, repository_id, endpoint, idempotency_key,
		request_fingerprint, revision_sha, status, finished_at)
		VALUES (?, ?, ?, 'import', 'test', REPEAT('b', 64), REPEAT('a', 40), 'succeeded', NOW(3))`,
		owner, project, repo)
	reject("job_without_sha", checkFailed, "UPDATE trace_sessions SET import_job_id = ? WHERE id = ?", job, sid)
	const snapshot = `UPDATE trace_sessions SET import_job_id = ?, revision_sha = ? WHERE id = ?`
	reject("invalid_sha", checkFailed, snapshot, job, strings.Repeat("g", 40), sid)
	exec(snapshot, job, strings.Repeat("a", 40), sid)
	reject("delete_linked_job", referenced, "DELETE FROM import_jobs WHERE id = ?", job)

	const event = `INSERT INTO trace_events (session_id, seq, operation_id, v, type, payload)
		VALUES (?, ?, ?, 1, 'session.started', JSON_OBJECT('title', '源码调查', 'agent', 'codex'))`
	exec(event, sid, 1, "op")
	exec(event, second, 1, "op") // Both keys are scoped to the session.
	reject("missing_session", missingParent, event, missing, 1, "op")
	reject("duplicate_seq", duplicate, event, sid, 1, "other")
	reject("duplicate_operation", duplicate, event, sid, 2, "op")
	reject("zero_seq", checkFailed, event, sid, 0, "zero")
	reject("blank_operation", checkFailed, event, sid, 2, " \t")
	reject("non_ascii_operation", checkFailed, event, sid, 2, "编号")
	reject("delete_session_with_history", referenced, "DELETE FROM trace_sessions WHERE id = ?", sid)

	const node = `INSERT INTO trace_events (session_id, seq, operation_id, v, type, payload)
		VALUES (?, ?, ?, 1, 'node.added', JSON_OBJECT('id', ?, 'kind', 'feature',
			'parent_id', 'root', 'label', '调查'))`
	for i, op := range []string{"OP", "op ", strings.Repeat("x", 64)} {
		exec(node, sid, i+2, op, op)
	}
	for name, update := range map[string]string{
		"unknown_version": "v = 2",
		"unknown_type":    "type = 'NODE.ADDED'",
		"array_payload":   "payload = JSON_ARRAY()",
	} {
		reject(name, checkFailed, "UPDATE trace_events SET "+update+" WHERE session_id = ? AND seq = 2", sid)
	}
	exec(`INSERT INTO trace_events (session_id, seq, operation_id, v, type, payload)
		VALUES (?, 5, 'finish', 1, 'session.finished', JSON_OBJECT('outcome', 'completed', 'summary', '完成'))`, sid)
	exec(`UPDATE trace_sessions SET status = 'completed', last_seq = 5, ended_at = NOW(3) WHERE id = ?`, sid)
	if err := tx.QueryRow("SELECT status, last_seq FROM trace_sessions WHERE id = ?", sid).
		Scan(&status, &seq); err != nil || status != "completed" || seq != 5 {
		t.Fatalf("finished session: status=%q, last_seq=%d, err=%v", status, seq, err)
	}
}
