package handler

import (
	"context"
	"encoding/base64"
	"errors"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"GoServer/internal/midware"
	"GoServer/internal/repository"
	"GoServer/internal/service"
	"GoServer/internal/trace"

	"github.com/gin-gonic/gin"
)

type TraceHandler struct {
	svc     *service.TraceService
	signals traceSignals
}

func NewTraceHandler(s *service.TraceService) *TraceHandler { return &TraceHandler{svc: s} }

const traceBase = "/projects/:id/trace-sessions"

func (h *TraceHandler) RegisterRoutes(private *gin.RouterGroup) {
	g := private.Group(traceBase)
	g.GET("", h.sessions)
	g.GET("/:sid", h.session)
	g.PUT("/:sid", h.write)
	g.POST("/:sid/events", h.write)
	g.GET("/:sid/events", h.events)
	g.GET("/:sid/graph", h.graph)
}

var sessionIDPattern = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)

func traceScope(c *gin.Context) (repository.TraceScope, bool) {
	c.Header("Cache-Control", "private, no-store")
	user, ok := midware.UserIDFromContext(c.Request.Context())
	if !ok {
		traceFailure(c, 401, "INVALID_TOKEN", "请重新登录")
		return repository.TraceScope{}, false
	}
	project, err := strconv.ParseUint(c.Param("id"), 10, 64)
	sid := c.Param("sid")
	if err != nil || project == 0 || sid != "" && !sessionIDPattern.MatchString(sid) {
		traceFailure(c, 400, "INVALID_ARGUMENT", "请检查项目编号和小写 UUID")
		return repository.TraceScope{}, false
	}
	return repository.TraceScope{UserID: user, ProjectID: project, SessionID: sid}, true
}

func traceFailure(c *gin.Context, status int, code, message string) {
	c.Set("trace_code", code)
	c.AbortWithStatusJSON(status, gin.H{"code": code, "message": message})
}
func traceError(c *gin.Context, err error) {
	switch {
	case errors.Is(err, context.DeadlineExceeded):
		traceFailure(c, 504, "DEADLINE_EXCEEDED", "请求超时")
	case errors.Is(err, repository.ErrNotFound):
		traceFailure(c, 404, "NOT_FOUND", "资源不存在")
	case errors.Is(err, repository.ErrInvalidPagination):
		traceFailure(c, 400, "INVALID_ARGUMENT", "请检查分页大小和游标")
	case errors.Is(err, service.ErrTraceReadOnly):
		traceFailure(c, 409, "PROJECT_READ_ONLY", "项目已归档")
	case errors.Is(err, service.ErrTraceOperationConflict):
		traceFailure(c, 409, "OPERATION_CONFLICT", "操作编号或会话已用于其他内容")
	case errors.Is(err, trace.ErrSessionClosed):
		traceFailure(c, 409, "SESSION_CLOSED", "会话已经结束")
	case errors.Is(err, trace.ErrInvalidReference), errors.Is(err, repository.ErrInvalidReference):
		traceFailure(c, 409, "INVALID_REFERENCE", "请检查节点引用和事件顺序")
	case errors.Is(err, trace.ErrNodeConflict):
		traceFailure(c, 409, "NODE_CONFLICT", "节点编号已存在")
	case errors.Is(err, trace.ErrInvalidTransition):
		traceFailure(c, 409, "INVALID_TRANSITION", "当前状态不允许此操作")
	case errors.Is(err, trace.ErrInvalidEvent):
		traceFailure(c, 400, "INVALID_EVENT", err.Error())
	case errors.Is(err, trace.ErrEventTooLarge):
		traceFailure(c, 413, "EVENT_TOO_LARGE", "事件超过 32 KiB")
	default:
		traceFailure(c, 503, "UNAVAILABLE", "当前无法确认，请稍后用相同操作重试")
	}
}
func traceOK(c *gin.Context, data any) { c.JSON(200, gin.H{"code": "SUCCESS", "data": data}) }

func (h *TraceHandler) write(c *gin.Context) {
	scope, ok := traceScope(c)
	if !ok {
		return
	}
	if c.ContentType() != "application/json" {
		traceFailure(c, 400, "INVALID_ARGUMENT", "需要 application/json")
		return
	}
	data, err := io.ReadAll(http.MaxBytesReader(c.Writer, c.Request.Body, trace.MaxEventBytes))
	if err != nil {
		var over *http.MaxBytesError
		if errors.As(err, &over) {
			traceError(c, trace.ErrEventTooLarge)
		} else {
			traceFailure(c, 400, "INVALID_ARGUMENT", "无法读取事件")
		}
		return
	}
	event, err := trace.DecodeEvent(data)
	if err != nil {
		traceError(c, err)
		return
	}
	create := c.Request.Method == http.MethodPut
	if create != (event.Type == trace.EventSessionStarted) {
		traceFailure(c, 400, "INVALID_EVENT", "session.started 仅允许通过 PUT 创建会话，其他事件使用 POST")
		return
	}
	receipt, err := h.svc.Record(c.Request.Context(), scope, event)
	if err != nil {
		c.Set("trace_commit_failed", true)
		traceError(c, err)
		return
	}
	status := http.StatusOK
	if create && !receipt.Duplicate {
		status = http.StatusCreated
	}
	c.Set("trace_seq", receipt.Seq)
	c.Set("trace_duplicate", receipt.Duplicate)
	if !receipt.Duplicate {
		h.signals.wake(scope.SessionID)
	}
	c.JSON(status, gin.H{"code": "SUCCESS", "data": receipt})
}

func traceQuery(c *gin.Context, allowed ...string) (url.Values, bool) {
	q, err := url.ParseQuery(c.Request.URL.RawQuery)
	for k, values := range q {
		if !slices.Contains(allowed, k) || len(values) != 1 || values[0] == "" {
			err = repository.ErrInvalidPagination
			break
		}
	}
	if err != nil {
		traceError(c, repository.ErrInvalidPagination)
		return nil, false
	}
	return q, true
}
func traceUint(q url.Values, key string, fallback uint64) (uint64, error) {
	if !q.Has(key) {
		return fallback, nil
	}
	return strconv.ParseUint(q.Get(key), 10, 64)
}
func encodeTraceCursor(cursor *repository.TraceSessionCursor) string {
	text := cursor.UpdatedAt.Format(time.RFC3339Nano) + "|" + cursor.ID
	return base64.RawURLEncoding.EncodeToString([]byte(text))
}
func decodeTraceCursor(text string) (*repository.TraceSessionCursor, error) {
	if text == "" {
		return nil, nil
	}
	if len(text) > 128 {
		return nil, repository.ErrInvalidPagination
	}
	data, err := base64.RawURLEncoding.Strict().DecodeString(text)
	stamp, id, ok := strings.Cut(string(data), "|")
	if err != nil || !ok || !sessionIDPattern.MatchString(id) {
		return nil, repository.ErrInvalidPagination
	}
	when, err := time.Parse(time.RFC3339Nano, stamp)
	if err != nil || when.Year() < 1000 {
		return nil, repository.ErrInvalidPagination
	}
	return &repository.TraceSessionCursor{UpdatedAt: when, ID: id}, nil
}

func (h *TraceHandler) sessions(c *gin.Context) {
	scope, ok := traceScope(c)
	if !ok {
		return
	}
	q, ok := traceQuery(c, "task_id", "cursor", "limit")
	if !ok {
		return
	}
	limit, le := traceUint(q, "limit", 20)
	id, te := traceUint(q, "task_id", 0)
	cursor, ce := decodeTraceCursor(q.Get("cursor"))
	if le != nil || limit < 1 || limit > 100 || te != nil || q.Has("task_id") && id == 0 || ce != nil {
		traceError(c, repository.ErrInvalidPagination)
		return
	}
	var task *uint64
	if id != 0 {
		task = &id
	}
	page, err := h.svc.Sessions(c.Request.Context(), scope, task, cursor, int(limit))
	if err != nil {
		traceError(c, err)
		return
	}
	rows := make([]sessionView, 0, len(page.Sessions))
	for _, s := range page.Sessions {
		rows = append(rows, viewSession(s))
	}
	data := gin.H{"sessions": rows}
	if page.Next != nil {
		data["next_cursor"] = encodeTraceCursor(page.Next)
	}
	traceOK(c, data)
}
func (h *TraceHandler) session(c *gin.Context) {
	scope, ok := traceScope(c)
	if !ok {
		return
	}
	header, err := h.svc.Session(c.Request.Context(), scope)
	if err != nil {
		traceError(c, err)
		return
	}
	traceOK(c, viewSession(*header))
}
func (h *TraceHandler) graph(c *gin.Context) {
	scope, ok := traceScope(c)
	if !ok {
		return
	}
	st, err := h.svc.Graph(c.Request.Context(), scope)
	if err != nil {
		traceError(c, err)
		return
	}
	// Only read immutable snapshot metadata after the projection.
	header, err := h.svc.Session(c.Request.Context(), scope)
	if err != nil {
		traceError(c, err)
		return
	}
	c.Set("trace_seq", st.LastSeq)
	traceOK(c, viewGraph(st, header))
}
func (h *TraceHandler) events(c *gin.Context) {
	scope, ok := traceScope(c)
	if !ok {
		return
	}
	q, ok := traceQuery(c, "limit", "after_seq")
	if !ok {
		return
	}
	limit, le := traceUint(q, "limit", 100)
	after, ae := traceUint(q, "after_seq", 0)
	if le != nil || limit < 1 || limit > 200 || ae != nil {
		traceError(c, repository.ErrInvalidPagination)
		return
	}
	page, status, err := h.svc.Events(c.Request.Context(), scope, after, int(limit))
	if err != nil {
		traceError(c, err)
		return
	}
	rows := make([]eventView, 0, len(page.Events))
	for _, e := range page.Events {
		row, err := viewEvent(e)
		if err != nil {
			traceError(c, err)
			return
		}
		rows = append(rows, row)
	}
	if len(rows) > 0 {
		c.Set("trace_seq", rows[len(rows)-1].Seq)
	}
	traceOK(c, gin.H{"events": rows, "last_seq": traceNumber(page.LastSeq), "status": status, "has_more": page.HasMore})
}
