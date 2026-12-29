package service

import (
	"context"

	"GoServer/internal/model"
	"GoServer/internal/repository"
)

type CatalogQuery struct {
	Page, PageSize int
	RepositoryID   uint64
	Status         string
}

// An owned project without bindings is a valid empty list. A missing project
// and a project owned by somebody else are indistinguishable to the caller.
func (s *SourceService) catalogScope(ctx context.Context, userID, projectID uint64, input CatalogQuery) (repository.SourceScope, error) {
	scope := repository.SourceScope{UserID: userID, ProjectID: projectID}
	if userID == 0 || projectID == 0 {
		return scope, ErrInvalidSourceInput
	}
	if !validSourcePagination(input.Page, input.PageSize, sourceListMaxPageSize) {
		return scope, ErrInvalidPagination
	}
	return scope, s.checkProject(ctx, scope)
}

func (s *SourceService) ListRepositories(ctx context.Context, userID, projectID uint64, input CatalogQuery) ([]model.Repository, int64, error) {
	if input.RepositoryID != 0 || input.Status != "" {
		return nil, 0, ErrInvalidSourceInput
	}
	scope, err := s.catalogScope(ctx, userID, projectID, input)
	if err != nil {
		return nil, 0, err
	}
	return s.store.ListRepositories(ctx, scope, input.Page, input.PageSize)
}

func (s *SourceService) ListImports(ctx context.Context, userID, projectID uint64, input CatalogQuery) ([]repository.ProjectImport, int64, error) {
	switch input.Status {
	case "", model.ImportJobQueued, model.ImportJobRunning, model.ImportJobSucceeded, model.ImportJobFailed:
	default:
		return nil, 0, ErrInvalidSourceInput
	}
	scope, err := s.catalogScope(ctx, userID, projectID, input)
	if err != nil {
		return nil, 0, err
	}
	return s.store.ListImports(ctx, scope, input.Page, input.PageSize, input.RepositoryID, input.Status)
}
