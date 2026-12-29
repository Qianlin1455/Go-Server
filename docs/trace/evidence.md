# 执行节点的源码定位与问答

在已登录的项目下，先通过 [v1 仓库绑定和导入](../source-retrieval-api.md) 准备一份成功快照。执行只可在创建时绑定导入，之后追加事件或导入新版本均不会更新绑定。未绑定的执行仍能查看地图、测试记录和上报位置。

## 绑定版本

记 `S = /api/v1/projects/:id/trace-sessions/:sid`。下列请求均使用 Bearer JWT。写入设置 `Content-Type: application/json`。创建时执行 `PUT S`，示例中的 42 需要换成本项目已成功导入的编号。

```json
{
  "v": 1,
  "operation_id": "demo-01",
  "type": "session.started",
  "payload": {
    "title": "核对问答何时跳过模型",
    "agent": "fixture",
    "import_job_id": 42
  }
}
```

`import_job_id` 是可省略的正整数。显式传空值、0、客户端 SHA 或用户身份都不合法。创建查询必须同时匹配 JWT 用户、项目、任务归属（如指定）、成功的导入和有效版本号。执行详情与节点接口中的导入编号为十进制字符串，SHA 保留完整的 40 位，界面可显示短 SHA。重试沿用原操作编号和原始内容，修改导入编号会发生冲突。

[演示事件](../Go-Server-v2.0-trace-demo.json) 默认未绑定。`reference` 只说明样例版本。若要展示真实源码，应先准备相同版本的成功导入，再给首事件添加对应的编号。仅回放事件不会生成源码快照。

## 查询位置

`GET S/nodes/:nid/source` 不接受查询参数。文件节点使用上报路径，其他节点查看直接的文件子节点。点击一条调用边时将它的 `location_id` 作为 `:nid`。例如 `handler-file` 对应样例的 Handler 第 86 行。

```json
{
  "code": "SUCCESS",
  "data": {
    "node_id": "ask-service",
    "status": "available",
    "workspace_status": "unverified",
    "import_job_id": "42",
    "revision_sha": "d7aebf9dec0bb9ffeb91425c4736e92926eab73e",
    "candidates": [
      {
        "node_id": "service-file",
        "path": "internal/service/ask_service.go",
        "line_start": 40,
        "line_end": 63
      }
    ],
    "file_id": "81",
    "path": "internal/service/ask_service.go",
    "line_start": 40,
    "line_end": 63,
    "content_sha256": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
  }
}
```

示例编号和哈希仅说明字段格式。当前协议没有提供本地工作区内容哈希，`workspace_status` 始终为 `unverified`。匹配路径和行号只能证实指定快照里存在该位置。服务端只在数据库中查找完整的仓库相对路径，区分大小写，统一路径分隔符。不存在任意本地文件读取接口。

| `status` | 建议交互 |
|---|---|
| `available` | 用返回的 `file_id` 请求 `GET /api/v1/projects/:id/source-files/:file_id`，核对版本和文件哈希，高亮闭区间内的行 |
| `unbound` | 没有快照，保留原上报内容。响应省略导入编号和 SHA |
| `file_missing` | 快照中没有该路径。新增但未导入的文件只有上报信息 |
| `out_of_range` | 文件为空或上报范围超出末行。禁止自行把范围截断为有效范围 |
| `no_location` | 没有直接文件位置，或创建、删除时未报告行区间 |
| `choose_file` | 展示 `candidates` 中的路径和范围，以选定的文件节点 ID 重新请求定位或问答 |

`candidates` 只代表上报的线索，按首次出现顺序返回。只有 `available` 才返回顶层文件编号、确认的有效行区间和文件内容哈希。普通浏览、投影和源码定位均不调用模型。

## 主动提问

`POST S/nodes/:nid/ask` 只接受一个问题，不接受查询参数、路径、导入编号或版本。请求体上限为 16 KiB，问题上限为 2 KiB，拒绝空白、重复字段、未知字段与尾随 JSON。

```json
{"question":"哪些分支会在调用模型前返回？"}
```

响应包含服务端核验的引用。下面的片段范围、哈希和编号为示意值。

```json
{
  "code": "SUCCESS",
  "data": {
    "answer": "检索证据不足时会提前返回。",
    "import_job_id": "42",
    "revision_sha": "d7aebf9dec0bb9ffeb91425c4736e92926eab73e",
    "citations": [{
      "evidence_id": "example-id",
      "path": "internal/service/ask_service.go",
      "revision_sha": "d7aebf9dec0bb9ffeb91425c4736e92926eab73e",
      "line_start": 1,
      "line_end": 100,
      "content_sha256": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
    }]
  }
}
```

1. 服务端重新验证当前会话与所选节点，只取绑定快照中目标文件与上报行区间相交的完整片段。按重合行数降序，起始行和片段编号升序，内容哈希相同只留一份。超过 4 KiB 的片段跳过。最多 4 段，源码合计最多 16 KiB。
2. 仅将问题与标记为不可信的源码片段交给模型。省略 Agent 标题、测试摘要和执行总结。上报内容不能替代快照证据。一次请求生成新的随机引用 ID，正文和 ID 以外的引用元数据由服务端组装。
3. 打开引用时按 `source` 已确认的同一文件显示引用行范围。引用哈希对应完整片段，定位哈希对应完整文件，二者可能不同。可用 [v1 片段接口](../source-retrieval-api.md) 复核。引用真实可追溯仍需要读者判断解释是否正确。
4. 项目级 [v1 问答](../ask-api.md) 保留原先的版本选择、关键词检索和数值型导入编号。节点问答无法找到证据时不回退到项目级检索。

| HTTP 与业务码 | 行为 |
|---|---|
| 200 `INSUFFICIENT_EVIDENCE` | 无可用片段、无绑定、位置有歧义或缺文件。响应带说明和 `citations: []`，不调用模型 |
| 400 `INVALID_ARGUMENT` / 413 `REQUEST_TOO_LARGE` | 请求字段或请求体大小不符合要求 |
| 401 / 404 `NOT_FOUND` | JWT 缺失或无效，或项目、执行、节点不存在或不属于当前用户 |
| 503 `AI_DISABLED` | 有证据但模型未配置，源码定位和快照浏览仍可用 |
| 502 `MODEL_INVALID_EVIDENCE` | 模型使用伪造或过期引用，不返回任何部分答案 |
| 502 `MODEL_INVALID_RESPONSE` / `MODEL_UPSTREAM_ERROR` | 模型响应结构不合规或服务错误 |
| 504 `MODEL_TIMEOUT` / `DEADLINE_EXCEEDED` | 模型或请求超时 |

## 逐段查看节点回答

`POST S/nodes/:nid/ask/stream` 复用上面的 Bearer JWT、JSON 请求体、快照范围和引用校验。旧的 `POST S/nodes/:nid/ask` 继续一次性返回 JSON。两者都由 `TRACE_ENABLED` 控制。`TRACE_STREAM_ENABLED` 单独控制执行事件订阅，关闭它仍能主动发起流式问答。

客户端用 `fetch` 发送 POST，建议带 `Accept: text/event-stream`。先检查 HTTP 状态和响应类型，首帧前的错误沿用上表的 HTTP 状态与 JSON 错误。流开始后按空行分隔事件，忽略以 `:` 开头的心跳注释。以下两帧来自同一个回答。

```text
event: delta
data: {"text":"检索证据"}

event: delta
data: {"text":"不足时会提前返回。"}

```

| 事件 | 如何处理 |
|---|---|
| `delta` | 将 `text` 按顺序追加为临时纯文本。此时尚未校验引用 |
| `done` | `data:` 后面的 JSON 与一次性问答的完整响应相同。用它替换草稿，再展示确认过的引用。无可用证据时直接发送 `INSUFFICIENT_EVIDENCE`，不调用模型 |
| `error` | 读取 `code` 和 `message`，清空草稿。即使 HTTP 为 200，出现 `MODEL_INVALID_EVIDENCE` 也不能把临时回答当作成功结果 |

没有收到 `done` 就断开也要丢弃草稿。客户端取消请求会终止上游调用。不要通过自动重连重复提交问题。模型忽略 `stream: true` 并返回 `application/json` 时，服务端只处理这一次响应，校验通过后直接发送 `done`。

请求最长 90 秒，JWT 更早到期时提前终止。模型调用最长 75 秒，每 10 秒发送一次心跳，单次向客户端写入最多等待 5 秒。代理转发时应禁用该路径的响应缓冲。模型流总量上限为 4 MiB，单个事件最多 512 KiB，拼接后的协议 JSON 最多 64 KiB，答案正文最多 8 KiB。实现与异常场景见[节点问答流式输出](../../改动/15.2-节点问答流式输出.md)。

## 复测

在已迁移至 18 的独立 `go_server_test` 上运行以下命令。使用合成源码和假模型，测试事务自动回滚。

```powershell
$env:AI_LIVE_TEST = '0'
$env:TRACE_STREAM_IDLE_TEST = '1'
go test ./internal/trace -count=1
go test ./internal/repository ./internal/llmclient ./internal/service ./internal/handler -run '^Test(Complete|CompletionStream|AnswerDraft|AskService|TraceEvidence|TraceAskStream|AskHandler|AskHTTPEndToEnd)' -count=1 -v
```

[HTTP 验收](../../internal/handler/trace_evidence_test.go) 将演示事件写入隔离库，再导入同路径的新版本。调用边仍定位旧 Handler 第 86 行，Service 仍定位第 40–63 行，旧版本问答只收到选定文件的片段。测试仅模拟该版本的位置，不包含真实仓库源码。

设计对照可阅读 MindTrail 的[位置校验](https://github.com/alaala-daka/MindTrail/blob/790198058b863c825fe26ec0bb2426fd632ba830/src-tauri/src/semantic/source.rs)与[证据选择](https://github.com/alaala-daka/MindTrail/blob/790198058b863c825fe26ec0bb2426fd632ba830/src-tauri/src/semantic/agent_evidence.rs)。本项目在服务端只允许读取已授权的导入快照。
