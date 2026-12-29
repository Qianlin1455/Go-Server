package repository

import (
	"context"

	"gorm.io/gorm"
	"gorm.io/gorm/logger"
)

// Restrict both metadata and evidence to the immutable session binding. The
// existing visibility join also checks project ownership and import success.
func (r *SourceStore) traceFiles(ctx context.Context, scope TraceScope) *gorm.DB {
	return r.visibleFiles(ctx, SourceScope{UserID: scope.UserID, ProjectID: scope.ProjectID}).
		Session(&gorm.Session{Logger: logger.Discard}). // keep reported paths out of SQL diagnostics
		Joins(`JOIN trace_sessions AS t ON t.project_id = f.project_id AND t.user_id = f.user_id
			AND t.import_job_id = f.import_job_id AND t.revision_sha = f.revision_sha`).
		Where("t.id = ?", scope.SessionID)
}

type TraceFile struct {
	ID            uint64
	ContentSHA256 string
	LastLine      uint32
}

// TraceFileLocation uses the same line numbering as the importer, including
// CRLF and files ending in a newline. Empty files have no spans and zero lines.
func (r *SourceStore) TraceFileLocation(ctx context.Context, scope TraceScope, path string) (TraceFile, error) {
	var file TraceFile
	err := r.traceFiles(ctx, scope).Where("f.path = ?", path).
		Select(`f.id, f.content_sha256, COALESCE((
			SELECT MAX(s.line_end) FROM source_spans AS s WHERE s.source_file_id = f.id
		), 0) AS last_line`).Take(&file).Error
	return file, databaseError(ctx, "locate trace source file", err)
}

// TraceSourceSpans returns complete imported spans. Do not truncate content
// because the stored checksum and citation line numbers cover the entire span.
func (r *SourceStore) TraceSourceSpans(ctx context.Context, scope TraceScope, fileID uint64,
	first, last uint32, maxSpanBytes int,
) ([]SourceMatch, error) {
	var matches []SourceMatch
	err := r.traceFiles(ctx, scope).
		Joins("JOIN source_spans AS s ON s.source_file_id = f.id").
		Where("f.id = ? AND s.line_start <= ? AND s.line_end >= ?", fileID, last, first).
		Where("OCTET_LENGTH(s.content) BETWEEN 1 AND ?", maxSpanBytes).
		Select(sourceMatchColumns).Find(&matches).Error
	return matches, databaseError(ctx, "get trace source spans", err)
}
