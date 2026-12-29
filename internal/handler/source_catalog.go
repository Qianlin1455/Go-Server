package handler

import (
	"errors"
	"net/url"
	"strconv"

	"GoServer/internal/service"

	"github.com/gin-gonic/gin"
)

func catalogRequest(c *gin.Context) (uint64, uint64, service.CatalogQuery, bool) {
	userID, projectID, _, ok := sourceRequestIDs(c, false)
	if !ok {
		return 0, 0, service.CatalogQuery{}, false
	}
	input, err := parseCatalogQuery(c.Request.URL.RawQuery)
	if err != nil {
		WriteServiceerror(c, err)
		return 0, 0, service.CatalogQuery{}, false
	}
	return userID, projectID, input, true
}

func parseCatalogQuery(raw string) (service.CatalogQuery, error) {
	input := service.CatalogQuery{Page: 1, PageSize: service.SourceDefaultPageSize}
	params, err := url.ParseQuery(raw)
	if err != nil {
		return input, service.ErrInvalidSourceInput
	}
	for key, values := range params {
		if len(values) != 1 || values[0] == "" {
			return input, service.ErrInvalidSourceInput
		}
		switch key {
		case "page", "page_size":
			value, err := strconv.ParseUint(values[0], 10, 31)
			if err != nil {
				return input, service.ErrInvalidPagination
			}
			if key == "page" {
				input.Page = int(value)
			} else {
				input.PageSize = int(value)
			}
		case "repository_id":
			input.RepositoryID, err = strconv.ParseUint(values[0], 10, 64)
			if err != nil || input.RepositoryID == 0 {
				return input, service.ErrInvalidSourceInput
			}
		case "status":
			input.Status = values[0]
		default:
			return input, service.ErrInvalidSourceInput
		}
	}
	return input, nil
}

func writeCatalogError(c *gin.Context, err error) {
	if errors.Is(err, service.ErrProjectNotFound) {
		writeImportError(c, service.ErrImportProjectNotFound)
		return
	}
	WriteServiceerror(c, err)
}

func (h *SourceHandler) ListRepositories(c *gin.Context) {
	userID, projectID, input, ok := catalogRequest(c)
	if !ok {
		return
	}
	repos, total, err := h.svc.ListRepositories(c.Request.Context(), userID, projectID, input)
	if err != nil {
		writeCatalogError(c, err)
		return
	}
	items := make([]gin.H, 0, len(repos))
	for _, repo := range repos {
		items = append(items, gin.H{
			"id": repo.ID, "project_id": repo.ProjectID, "owner": repo.Owner, "repo": repo.Repo,
			"default_branch": repo.DefaultBranch, "last_sha": repo.LastSHA,
			"created_at": repo.CreatedAt, "updated_at": repo.UpdatedAt,
		})
	}
	writeSourceSuccess(c, gin.H{"items": items, "total": total, "page": input.Page, "page_size": input.PageSize})
}

func (h *SourceHandler) ListImports(c *gin.Context) {
	userID, projectID, input, ok := catalogRequest(c)
	if !ok {
		return
	}
	jobs, total, err := h.svc.ListImports(c.Request.Context(), userID, projectID, input)
	if err != nil {
		writeCatalogError(c, err)
		return
	}
	items := make([]gin.H, 0, len(jobs))
	for _, job := range jobs {
		items = append(items, gin.H{
			"id": job.ID, "project_id": job.ProjectID, "repository_id": job.RepositoryID,
			"owner": job.Owner, "repo": job.Repo, "status": job.Status, "attempts": job.AttemptCount,
			"revision_sha": job.RevisionSHA, "created_at": job.CreatedAt, "updated_at": job.UpdatedAt,
		})
	}
	writeSourceSuccess(c, gin.H{"items": items, "total": total, "page": input.Page, "page_size": input.PageSize})
}
