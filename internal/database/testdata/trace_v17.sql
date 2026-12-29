-- Synthetic, local fixtures for an empty database migrated through 000017.
SET timestamp = 1767323045.678; -- 2026-01-02 03:04:05.678 UTC
INSERT INTO users (id, username, email, password_hash) VALUES
    (1, 'sample-a', 'a@example.test', 'unused-a'),
    (2, 'sample-b', 'b@example.test', 'unused-b');
INSERT INTO projects (id, user_id, name, description, status) VALUES
    (11, 1, '源码调查', '保留中文和表情 🔎', 'active'),
    (12, 2, '源码调查', NULL, 'archived');
INSERT INTO conversations (id, user_id, project_id, title) VALUES
    (21, 1, 11, '如何理解导入流程'),
    (22, 2, NULL, '未关联项目的对话');
INSERT INTO messages (id, conversation_id, role, content) VALUES
    (31, 21, 'user', '检查导入后的源码'),
    (32, 21, 'assistant', '先看任务，再看快照。'),
    (33, 22, 'user', '另一位用户的消息');

INSERT INTO tasks (id, user_id, project_id, source_message_id, title, status, version, completed_at) VALUES
    (41, 1, 11, 31, '核对快照', 'done', 3, '2026-01-02 03:04:05.678'),
    (42, 2, 12, NULL, '待复盘', 'todo', 1, NULL);
INSERT INTO task_status_audits (task_id, actor_user_id, from_status, to_status, from_version, to_version) VALUES
    (41, 1, 'todo', 'doing', 1, 2),
    (41, 1, 'doing', 'done', 2, 3);
INSERT INTO task_evidence (id, task_id, created_by, type, text, status) VALUES
    (1, 41, 1, 'test_output', '测试通过', 'submitted'),
    (2, 42, 2, 'experiment_text', '', 'draft');
INSERT INTO task_reviews (task_id, reviewer_type, reviewer_user_id, decision, feedback) VALUES
    (41, 'ai', NULL, 'suggested_pass', '检查记录完整'),
    (41, 'human', 1, 'approved', '通过');

SET @revision = REPEAT('a', 40), @next_revision = REPEAT('b', 40);
SET @line1 = 'package demo', @line2 = 'func Answer() int { return 42 }';
SET @source = CONCAT(@line1, CHAR(10), @line2);
INSERT INTO repositories (id, project_id, owner, repo, default_branch, last_sha)
    VALUES (51, 11, 'example', 'trace-demo', 'main', @next_revision);
INSERT INTO import_jobs (id, user_id, project_id, repository_id, endpoint, idempotency_key,
    request_fingerprint, revision_sha, status, attempt_count, started_at, last_attempt_at,
    finished_at, result_tree_sha, result_file_count, result_total_bytes) VALUES
    (61, 1, 11, 51, 'import', 'sample-a', REPEAT('a', 64), @revision, 'succeeded', 1,
     NOW(3), NOW(3), NOW(3), REPEAT('c', 40), 1, OCTET_LENGTH(@source)),
    (62, 1, 11, 51, 'import', 'sample-b', REPEAT('b', 64), @next_revision, 'queued', 0,
     NULL, NULL, NULL, NULL, NULL, NULL);

INSERT INTO outbox_events (event_id, job_id, event_type, revision_sha, payload, status, sent_at)
SELECT event_id, id, 'ImportRequested', revision_sha,
    JSON_OBJECT('event_id', event_id, 'event_type', 'ImportRequested', 'schema_version', 1,
        'occurred_at', '2026-01-02T03:04:05.678Z', 'job_id', id, 'user_id', user_id,
        'project_id', project_id, 'repository_id', repository_id, 'revision_sha', revision_sha),
    IF(id = 61, 'sent', 'pending'), IF(id = 61, NOW(3), NULL)
FROM (SELECT CONCAT('00000000-0000-4000-8000-', LPAD(id, 12, '0')) AS event_id, j.*
      FROM import_jobs AS j) AS jobs;

INSERT INTO source_files (id, import_job_id, user_id, project_id, repository_id, revision_sha,
    path, blob_sha, content_sha256, language, size_bytes, content)
    VALUES (71, 61, 1, 11, 51, @revision, 'demo/answer.go', REPEAT('d', 40),
            SHA2(@source, 256), 'go', OCTET_LENGTH(@source), @source);
INSERT INTO source_spans (source_file_id, span_index, line_start, line_end, content, content_sha256) VALUES
    (71, 0, 1, 1, @line1, SHA2(@line1, 256)),
    (71, 1, 2, 2, @line2, SHA2(@line2, 256));
SET timestamp = DEFAULT;
