package tracemcp

import (
	"context"
	"encoding/json/jsontext"
	"encoding/json/v2"
	"errors"
	"reflect"
	"regexp"
	"strings"

	"GoServer/internal/trace"

	"github.com/google/jsonschema-go/jsonschema"
	"github.com/google/uuid"
	"github.com/modelcontextprotocol/go-sdk/mcp"
)

type tool struct {
	name, description string
	kind              trace.EventType
	payload           trace.Payload
}

var tools = []tool{
	{"trace_start", "开始执行并返回 session_id。首次调用省略两个 ID，重试同时复用 session_id 和 operation_id。", trace.EventSessionStarted, trace.SessionStarted{}},
	{"trace_node", "登记节点，父节点须先存在，顶级父节点为 root。文件需仓库相对路径和 action，read/modify 必填闭区间行号。", trace.EventNodeAdded, trace.NodeAdded{}},
	{"trace_link", "报告已核对的调用或导入关系，可用 location_id 指向文件节点。", trace.EventEdgeAdded, trace.EdgeAdded{}},
	{"trace_progress", "更新功能状态，blocked 可恢复 running。", trace.EventNodeStatusChanged, trace.NodeStatusChanged{}},
	{"trace_check", "报告检查结果和简短摘要，未运行填 not_run。不要提交密钥、源码或原始命令输出。", trace.EventCheckReported, trace.CheckReported{}},
	{"trace_finish", "说明结论与未验证项并结束执行，业务任务状态保持不变。", trace.EventSessionFinished, trace.SessionFinished{}},
}

const sessionPattern = "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$"

var (
	validSession = regexp.MustCompile(sessionPattern)
	sensitive    = regexp.MustCompile(`(?i)(bearer\s+\S+|-----begin [^-]*private key|eyJ[\w-]+\.eyJ[\w-]+\.[\w-]+|(?:password|token|secret|api[_-]?key)\s*[:=]\s*\S+|\b(?:sk-|ghp_|github_pat_)[\w-]{16,})`)
)

// Derive the public schema from the same payload structs accepted by DecodeEvent.
// In this protocol pointer fields may be absent but never explicitly null.
func (t tool) schema() *jsonschema.Schema {
	s, err := jsonschema.ForType(reflect.TypeOf(t.payload), nil)
	if err != nil {
		panic(err)
	}
	for _, p := range s.Properties {
		if len(p.Types) == 2 && p.Types[0] == "null" {
			p.Type, p.Types = p.Types[1], nil
		}
	}
	switch t.kind {
	case trace.EventNodeAdded:
		s.Properties["kind"].Enum = []any{"feature", "api", "symbol", "file"}
		s.Properties["action"].Enum = []any{"read", "create", "modify", "delete"}
	case trace.EventEdgeAdded:
		s.Properties["kind"].Enum = []any{"calls", "imports"}
	case trace.EventNodeStatusChanged:
		s.Properties["status"].Enum = []any{"running", "blocked", "done"}
	case trace.EventCheckReported:
		s.Properties["result"].Enum = []any{"passed", "failed", "not_run"}
	case trace.EventSessionFinished:
		s.Properties["outcome"].Enum = []any{"completed", "failed", "cancelled"}
	}
	s.Properties["session_id"] = &jsonschema.Schema{Type: "string", Pattern: sessionPattern, Description: "trace_start 返回的会话 ID"}
	s.Properties["operation_id"] = &jsonschema.Schema{Type: "string", MaxLength: new(trace.MaxOperationIDLength), Description: "首次自动分配。仅重试相同操作时复用。"}
	if t.kind != trace.EventSessionStarted {
		s.Required = append(s.Required, "session_id")
	}
	return s
}

// Keep canonical bytes and identities together throughout transport retries.
type operation struct {
	Session string         `json:"session_id"`
	ID      string         `json:"operation_id"`
	Body    jsontext.Value `json:"event"`
}

func (t tool) parse(data []byte, token string) (operation, string) {
	var args map[string]jsontext.Value
	if json.Unmarshal(data, &args) != nil || args == nil {
		return operation{}, "INVALID_ARGUMENTS"
	}
	sid, hasSession := args["session_id"]
	id, hasID := args["operation_id"]
	delete(args, "session_id")
	delete(args, "operation_id")
	var op operation
	if t.kind == trace.EventSessionStarted && !hasSession && !hasID {
		op.Session = uuid.NewString()
	} else if json.Unmarshal(sid, &op.Session) != nil || !validSession.MatchString(op.Session) {
		return operation{}, "INVALID_SESSION_ID"
	} else if t.kind == trace.EventSessionStarted && !hasID {
		return operation{}, "MISSING_OPERATION_ID"
	}
	if hasID {
		if json.Unmarshal(id, &op.ID) != nil || op.ID == "" {
			return operation{}, "INVALID_OPERATION_ID"
		}
	} else {
		op.ID = uuid.NewString()
	}
	// Decode via the domain contract, preserving uint64 IDs and rejecting
	// unexpected fields, nulls and invalid paths before anything hits disk.
	body, err := json.Marshal(map[string]any{"v": trace.ProtocolVersion, "operation_id": op.ID, "type": t.kind, "payload": args})
	if err != nil {
		return operation{}, "INVALID_ARGUMENTS"
	}
	event, err := trace.DecodeEvent(body)
	if errors.Is(err, trace.ErrEventTooLarge) {
		return operation{}, "EVENT_TOO_LARGE"
	}
	if err != nil {
		return operation{}, "INVALID_ARGUMENTS"
	}
	op.Body, err = json.Marshal(event)
	if err != nil {
		return operation{}, "INVALID_ARGUMENTS"
	}
	if sensitive.Match(op.Body) || (token != "" && strings.Contains(string(op.Body), token)) {
		return operation{}, "SENSITIVE_INPUT"
	}
	return op, ""
}

type result struct {
	Session  string `json:"session_id,omitempty"`
	ID       string `json:"operation_id,omitempty"`
	Delivery string `json:"delivery"`
	Code     string `json:"code"`
	Message  string `json:"message,omitempty"`
	*receipt
}

func newServer(token string, submit func(context.Context, operation) result) *mcp.Server {
	server := mcp.NewServer(&mcp.Implementation{Name: "go-server-trace", Version: "1.0.0"}, nil)
	for _, t := range tools {
		server.AddTool(&mcp.Tool{Name: t.name, Description: t.description, InputSchema: t.schema()}, func(ctx context.Context, req *mcp.CallToolRequest) (*mcp.CallToolResult, error) {
			op, code := t.parse(req.Params.Arguments, token)
			r := result{Delivery: "rejected", Code: code, Message: "Check the tool schema and remove credentials. No event was queued."}
			if code == "" {
				r = submit(ctx, op)
			}
			text, err := json.Marshal(r)
			if err != nil {
				return nil, errors.New("cannot encode tool result")
			}
			return &mcp.CallToolResult{
				StructuredContent: r, Content: []mcp.Content{&mcp.TextContent{Text: string(text)}},
				IsError: r.Delivery == "rejected" || r.Message != "",
			}, nil
		})
	}
	return server
}
