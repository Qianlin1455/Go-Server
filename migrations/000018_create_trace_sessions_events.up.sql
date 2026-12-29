CREATE TABLE trace_sessions (
    id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    project_id BIGINT UNSIGNED NOT NULL,
    user_id BIGINT UNSIGNED NOT NULL,
    task_id BIGINT UNSIGNED NULL,
    import_job_id BIGINT UNSIGNED NULL,
    revision_sha CHAR(40) CHARACTER SET ascii COLLATE ascii_bin NULL,

    title VARCHAR(200) NOT NULL,
    agent TEXT NOT NULL,
    status VARCHAR(16) COLLATE utf8mb4_0900_bin NOT NULL DEFAULT 'running',
    last_seq BIGINT UNSIGNED NOT NULL DEFAULT 0,
    started_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)
        ON UPDATE CURRENT_TIMESTAMP(3),
    ended_at DATETIME(3) NULL,

    PRIMARY KEY (id),
    KEY idx_trace_sessions_project_user_updated_id (project_id, user_id, updated_at, id),
    KEY idx_trace_sessions_task_user_id (task_id, user_id, id),
    KEY idx_trace_sessions_import_job (import_job_id),

    CONSTRAINT fk_trace_sessions_project_user
        FOREIGN KEY (project_id, user_id) REFERENCES projects (id, user_id)
        ON DELETE RESTRICT,
    -- The service also checks that the task belongs to this project.
    CONSTRAINT fk_trace_sessions_task_user
        FOREIGN KEY (task_id, user_id) REFERENCES tasks (id, user_id)
        ON DELETE RESTRICT,
    CONSTRAINT fk_trace_sessions_import_job
        FOREIGN KEY (import_job_id) REFERENCES import_jobs (id)
        ON DELETE RESTRICT,

    CONSTRAINT chk_trace_sessions_uuid CHECK (
        REGEXP_LIKE(id, '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$', 'c')
    ),
    CONSTRAINT chk_trace_sessions_title CHECK (REGEXP_LIKE(title, '[^[:space:]]')),
    CONSTRAINT chk_trace_sessions_agent CHECK (REGEXP_LIKE(agent, '[^[:space:]]')),
    CONSTRAINT chk_trace_sessions_snapshot CHECK (
        (import_job_id IS NULL AND revision_sha IS NULL)
        OR (import_job_id IS NOT NULL AND revision_sha IS NOT NULL
            AND REGEXP_LIKE(revision_sha, '^[0-9a-fA-F]{40}$'))
    ),
    CONSTRAINT chk_trace_sessions_status CHECK (
        (status = 'running' AND ended_at IS NULL)
        OR (status IN ('completed', 'failed', 'cancelled')
            AND ended_at IS NOT NULL AND ended_at >= started_at)
    )
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE trace_events (
    session_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    seq BIGINT UNSIGNED NOT NULL,
    -- NO PAD preserves trailing spaces. The CHECK below limits IDs to ASCII.
    operation_id VARCHAR(64) COLLATE utf8mb4_0900_bin NOT NULL,
    v INT UNSIGNED NOT NULL,
    type VARCHAR(32) COLLATE utf8mb4_0900_bin NOT NULL,
    payload JSON NOT NULL,
    created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    PRIMARY KEY (session_id, seq),
    UNIQUE KEY uk_trace_events_session_operation (session_id, operation_id),
    CONSTRAINT fk_trace_events_session
        FOREIGN KEY (session_id) REFERENCES trace_sessions (id)
        ON DELETE RESTRICT,

    CONSTRAINT chk_trace_events_seq CHECK (seq > 0),
    CONSTRAINT chk_trace_events_operation CHECK (
        OCTET_LENGTH(operation_id) = CHAR_LENGTH(operation_id)
        AND REGEXP_LIKE(operation_id, '[^[:space:]]')
    ),
    CONSTRAINT chk_trace_events_version CHECK (v = 1),
    CONSTRAINT chk_trace_events_type CHECK (
        type IN ('session.started', 'node.added', 'edge.added',
                 'node.status_changed', 'check.reported', 'session.finished')
    ),
    CONSTRAINT chk_trace_events_payload CHECK (JSON_TYPE(payload) = 'OBJECT')
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
