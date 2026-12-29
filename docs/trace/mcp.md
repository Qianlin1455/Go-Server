# 让 Codex 向 Go-Server 上报 Trace

适配器运行在本机，通过 [MCP stdio](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports#stdio)接收工具调用，写入 [Trace API](./protocol-v1.md)。它只处理主动上报的事件，不扫描工作区，不自动验收业务任务。实现参考了 MindTrail 的[工具定义](https://github.com/alaala-daka/MindTrail/blob/790198058b863c825fe26ec0bb2426fd632ba830/src-tauri/src/producer/tools.rs)、[标准输入输出](https://github.com/alaala-daka/MindTrail/blob/790198058b863c825fe26ec0bb2426fd632ba830/src-tauri/src/producer/mcp_stdio.rs)和[队列恢复](https://github.com/alaala-daka/MindTrail/blob/790198058b863c825fe26ec0bb2426fd632ba830/src-tauri/src/producer/queue.rs)。工具名称和 HTTP 格式以本项目为准。

## 1. 准备进程和登录环境

使用 Go 1.27.1，在仓库根目录的 PowerShell 7 终端执行。示例把程序放在当前用户的应用目录。先按根目录 README 配好 API，本机演示启动服务时设置 `SERVER_ADDR=127.0.0.1:8080` 并启用 Trace。在同一服务上登录，准备有写权限的项目，在启动 Codex 的终端注入短期访问令牌。

```powershell
$bin = Join-Path $env:LOCALAPPDATA 'GoServer\bin'
New-Item -ItemType Directory -Force -Path $bin | Out-Null
$traceMcp = Join-Path $bin 'trace-mcp.exe'
$traceCall = Join-Path $bin 'trace-call.exe'
go build -o $traceMcp ./cmd/trace-mcp
go build -o $traceCall ./scripts/trace-mcp

$env:TRACE_API_URL = 'http://127.0.0.1:8080'
$env:TRACE_PROJECT_ID = Read-Host '可写项目的数字 ID'
$env:TRACE_TOKEN = (Read-Host '访问令牌，不含 Bearer 前缀' -MaskInput)
$me = Invoke-RestMethod "$env:TRACE_API_URL/api/v1/users/me" -Headers @{Authorization="Bearer $env:TRACE_TOKEN"}
$env:TRACE_USER_ID = [string]$me.data.user_id
$env:TRACE_QUEUE_DIR = Join-Path $env:LOCALAPPDATA 'GoServer\trace-queue'
$traceMcp
```

`TRACE_API_URL` 可省略，默认值与示例一致。HTTP 只接受回环 IP，远程服务用 HTTPS。适配器拒绝重定向。指定 `TRACE_USER_ID` 使离线写入能够先确定账号。每个适配器进程首次投递前用 `GET /api/v1/users/me` 复核身份。启动脚本和工具参数均无需保存令牌。请勿把登录响应、令牌或数据库连接串复制到聊天、命令历史、配置文件或提交中。

## 2. 先在终端确认一次工具调用

以下操作会在指定项目中创建并结束一个测试会话。联调客户端以真实 [Go SDK](https://github.com/modelcontextprotocol/go-sdk/tree/v1.9.1) 启动适配器。PowerShell 管道使用 UTF-8。仅测试协议和故障时可直接运行文末的隔离测试。

```powershell
$start = @{ title='检查 MCP 连通性'; agent='SDK smoke test' } |
    ConvertTo-Json -Compress | & $traceCall $traceMcp trace_start | ConvertFrom-Json
$start
if ($start.delivery -eq 'committed') {
    @{ session_id=$start.session_id; outcome='completed'; summary='只验证了连通性，未运行项目测试。' } |
        ConvertTo-Json -Compress | & $traceCall $traceMcp trace_finish
}
```

工具返回 `session_id` 和 `operation_id`。读取服务端图时使用 `GET /api/v1/projects/{项目 ID}/trace-sessions/{会话 ID}/graph`。不带工具名的 `trace-call <适配器路径>` 也支持每行一个 `{"name":"工具名","arguments":{...}}`，多行共用同一个 MCP 会话，遇到工具错误时停止。这个进程与 Codex 同时使用同一目标目录时会争用写锁，联调结束后再启动 Codex。

## 3. 配置 Codex

将下面的表合并到个人 `~/.codex/config.toml`。把 `command` 换成上一步输出的绝对路径，保留 TOML 单引号，避免反斜杠转义。已有同名表时只更新对应条目。配置格式参见 [Codex MCP 文档](https://developers.openai.com/codex/mcp/)。从刚才的终端启动新的 Codex 进程，让它继承本次登录的环境。适配器和联调客户端都不修改个人配置。

```toml
[mcp_servers.go_server_trace]
command = 'C:\Users\YOUR_NAME\AppData\Local\GoServer\bin\trace-mcp.exe'
env_vars = ["TRACE_API_URL", "TRACE_USER_ID", "TRACE_PROJECT_ID", "TRACE_TOKEN", "TRACE_QUEUE_DIR"]
```

在 Codex 中查看可用工具，确认下面 6 项可用。每个工具的参数都直接填写事件 payload 字段。除 `trace_start` 外，其余五个工具必须带上同一个 `session_id`。请逐次等待存在依赖的调用返回。只上报仓库相对路径、经过核实的位置和简短结论，避免上传源码正文、密钥和未处理的日志。

| 工具 | 必填字段 | 可选字段和注意事项 |
|---|---|---|
| `trace_start` | title、agent | task_id、import_job_id 使用正整数，首调省略 session_id 和 operation_id |
| `trace_node` | id、kind、parent_id、label | 顶层父 ID 用 root。file 还需 path、action，read 和 modify 填 line_start、line_end |
| `trace_link` | from、to、kind | calls 或 imports，location_id 应指向文件节点 |
| `trace_progress` | id、status | 只改功能节点，支持 running、blocked、done |
| `trace_check` | node_id、name、result、summary | passed、failed、not_run 选其一，摘要不超过 2 KiB |
| `trace_finish` | outcome、summary | completed、failed、cancelled 选其一，说明未验证项 |

**从工作区接续**　在「新建执行」里填写根节点标题，按需关联任务和源码版本。点「开始执行」后网页已经写入 `session.started`。点「连接 Agent 继续执行」，核对账号及 `TRACE_PROJECT_ID` 并复制上报要求。MCP 进程在启动时读取环境，切换项目后请重新连接。第一条工具调用用 `trace_node`，填写指引里的 `session_id` 和 `parent_id=root`。新功能节点的 `id` 须在该执行内唯一。重复调用 `trace_start` 可能另开一张地图。详见[自定义根节点](../../改动/16.4-自定义根节点与接续上报.md)。

**从 Agent 发起新执行**　尚未在网页建图时，可以这样发起第一次调查。

> 只读调查本项目源码问答在什么条件下提前返回。先调用 trace_start，使用返回的会话 ID。核对 Handler 和 Service 后用 trace_node 依次登记功能、接口、函数和相对文件路径，核对行号后用 trace_link 上报连线。用 trace_check 如实报告测试情况，未运行就填 not_run。用 trace_progress 和 trace_finish 总结。不要修改代码或上传源码。

## 4. 解读回执和补发

| 结果 | 已发生的事 | 下一步 |
|---|---|---|
| `committed` | 服务端已确认，返回 seq、last_seq、duplicate 和会话 status | 可在网页或 API 核对该序号 |
| `queued` | 已持久化，尚未确认。断网、超时、5xx、限流或前序依赖都会出现 | 保留目录和两个 ID。已排队的事件不要用新 ID 重发 |
| `rejected` | 本次请求被拒绝，例如参数有误、同键不同内容、目录不可写或队列已满 | 根据错误码检查参数和本地记录，不作成功处理 |

JSON-RPC 请求 ID 仅用于本次通信。每次独立调用默认分配新的操作 UUID，即使参数相同也代表两次上报。若要确认原操作，必须携带同一会话 ID、原 `operation_id` 和原参数，开始事件也要同时提供两个 ID。服务端会返回原 `seq`，此时 `duplicate` 和 `last_seq` 可变化。若丢了整次工具响应，先查待发记录和会话事件，再决定是否新建操作。

```powershell
& $traceMcp list
# 若要手动重试，先退出占用该目录的 MCP 进程
& $traceMcp flush
```

`list` 只列出当前目标的操作标识和状态，不需要令牌。运行中读取的是瞬时列表。`flush` 按顺序尝试待发项，输出剩余项，有剩余时退出码非零。服务常驻时每 500 毫秒检查到期记录，网络失败后使用带随机抖动的指数退避，首次约 1–2 秒，上限 64 秒。若 API 返回 429，按 Retry-After 的秒数或 HTTP 日期延后，手动重试也保留等待期。

- `AUTH_REQUIRED` 或 `ACCOUNT_MISMATCH` 会暂停当前进程的所有发送。用原账号登录，把新令牌注入环境并重启。切换账号、项目或 API 地址会进入各自独立的目录，不迁移旧记录。
- 409、404 等业务错误保留本次操作及后续依赖，同一会话停止自动重试。先通过 API 核对资源和前置事件，修复原因后执行 `flush`。无法修复的历史冲突保留原记录，重做时开始新会话。
- `QUEUE_FULL` 表示此目标已积压 10,000 项，先恢复发送。`QUEUE_IO` 或 `QUEUE_CLEANUP` 需检查磁盘、权限和记录再重启。后者表示服务端已经确认，重启可能使用原 ID 再确认一次。切勿编造新的操作 ID 规避冲突。
- 停止使用后可运行 `Remove-Item Env:TRACE_TOKEN` 清除当前 PowerShell 的令牌。已启动的子进程需另行退出。

## 5. 保存范围、清理和验证

默认目录为 Go 的 `os.UserConfigDir()/go-server/trace-mcp`。若指定 `TRACE_QUEUE_DIR`，请使用仓库外的私有本地绝对路径，避免共享盘和云同步。其下按服务、账号和项目生成独立子目录。Windows 使用当前用户的 ACL，Unix 使用目录 0700、文件 0600。每个待发文件含目标、会话与操作 ID、经过字段及敏感信息检查的事件和重试状态。文件为明文，过滤无法识别所有秘密。目录锁在进程退出时释放，空的 `.lock` 文件可保留。适配器不持久化认证头或登录令牌。

备份时先退出该队列的写进程，完整复制对应私有子目录并保持相同权限。恢复时使用原账号、项目和服务，检查 `list` 后再启动或补发。已确认记录自动移除。仅当当前目标 `list` 显示空数组、无活跃写进程且无需保留备份时，再清理该目标空目录。清理本地文件无法删除服务器已经确认的历史。

```powershell
go test -race ./internal/tracemcp -count=1 -v
go vet ./cmd/trace-mcp ./internal/tracemcp ./scripts/trace-mcp
```

上述测试只使用临时目录、模拟凭据和随机回环端口，不读取日常数据库或修改个人 MCP 配置。
