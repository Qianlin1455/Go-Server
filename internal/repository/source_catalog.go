package repository

import (
	"context"
	"time"

	"GoServer/internal/model"
)

func (s *SourceStore) ListRepositories(ctx context.Context, scope SourceScope, page, pageSize int) ([]model.Repository, int64, error) {
	query := s.db.WithContext(ctx).Table("repositories AS r").
		Joins("JOIN projects AS p ON p.id = r.project_id").
		Where("p.user_id = ? AND r.project_id = ?", scope.UserID, scope.ProjectID)
	return readSourcePage[model.Repository](ctx, "list repositories", query, page, pageSize,
		"r.id, r.project_id, r.owner, r.repo, r.default_branch, r.last_sha, r.created_at, r.updated_at", "r.id DESC")
}

// ProjectImport deliberately omits request keys, worker leases and raw errors.
type ProjectImport struct {
	ID           uint64
	ProjectID    uint64
	RepositoryID uint64
	Owner        string
	Repo         string
	Status       string
	AttemptCount uint16
	RevisionSHA  string
	CreatedAt    time.Time
	UpdatedAt    time.Time
}

func (s *SourceStore) ListImports(ctx context.Context, scope SourceScope, page, pageSize int, repositoryID uint64, status string) ([]ProjectImport, int64, error) {
	// Join on the same composite keys enforced by the schema, for both
	// the page and the count.
	query := s.db.WithContext(ctx).Table("import_jobs AS j").
		Joins("JOIN projects AS p ON p.id = j.project_id AND p.user_id = j.user_id").
		Joins("JOIN repositories AS r ON r.id = j.repository_id AND r.project_id = j.project_id").
		Where("j.user_id = ? AND j.project_id = ?", scope.UserID, scope.ProjectID)
	if repositoryID != 0 {
		query = query.Where("j.repository_id = ?", repositoryID)
	}
	if status != "" {
		query = query.Where("j.status = ?", status)
	}
	return readSourcePage[ProjectImport](ctx, "list imports", query, page, pageSize,
		"j.id, j.project_id, j.repository_id, r.owner, r.repo, j.status, j.attempt_count, j.revision_sha, j.created_at, j.updated_at", "j.id DESC")
}
