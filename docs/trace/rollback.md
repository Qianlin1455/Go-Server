# 关闭实时推送、暂停采集和回滚旧应用

**先保留数据，再切换进程。** `TRACE_STREAM_ENABLED` 和 `TRACE_ENABLED` 都在服务启动时读取。每次修改后重启目标实例。保留数据库版本 18、原会话、待发目录和操作编号。此流程没有执行 `down`，也没有删除待发文件。

## 五阶段实测

2026-12-29 在 Windows amd64、Go 1.27.1 和隔离 MySQL 8.0.45 上实测。五个阶段在同一回环地址 `127.0.0.1:54384` 依次启动，使用专用新账号、项目、MCP 目录和一致的 JWT 签名配置。完整一轮共 7.38 秒，包含进程切换和回执核对，不含编译时间。

| 阶段 | 操作 | 观察结果 |
|---|---|---|
| 1. 启用 Trace 和 SSE | 注册登录，创建项目、任务及绑定成功导入的执行。订阅 `stream?after_seq=0`，随后通过 MCP 上报功能节点 | 收到历史事件 1 和新事件 2。两个 SSE 编号与 MCP 返回的操作均对应 |
| 2. 关闭 SSE | 保留 Trace，重启并用同一账号登录。从序号 2 轮询，追加文件节点，再次轮询 | 流接口返回 404，事件接口先返回空数组，随后只返回事件 3。带斜杠的节点 ID 经 URL 编码后可定位快照 |
| 3. 关闭 Trace | 显式保留 SSE 开关为真，重启。尝试调用 8 个 Trace 路由，依次用 MCP 上报进度和结束 | 列表、详情、图、事件读写、流、源码定位和问答均返回 404。两次上报保存在队列，服务器仍有 3 条事件 |
| 4. 切回旧应用 | 登录，读项目、列任务、将任务从 `todo` 更新为 `doing`，同键提交两次导入，查询导入和快照，发起项目问答 | 导入先返回 202，重试返回 200，任务编号相同，只有 1 条待发 Outbox。文件内容和 SHA-256 正确。问答返回 503 `AI_DISABLED`。Trace 事件数仍为 3，本地待发仍为 2 |
| 5. 恢复新版 | 恢复两个开关，重新登录原账号，核实会话游标后执行 `flush`。再次用相同操作编号和内容提交结束事件 | 待发操作按原编号依次获得 4、5，队列清空。再次确认仍返回 5 和 `duplicate=true`。图为 `completed`，业务任务仍为 `doing`，导入仍在排队 |

每次切换前均检查 `schema_migrations` 为 18 且 `dirty=0`。用当前用户、项目和会话三项共同过滤，核对会话游标、事件总数、不同操作编号数以及绑定的任务和导入编号。

## 准备隔离演练

1. 使用 [迁移说明](./migration.md) 准备版本 18 的独立数据库。仅将 `MYSQL_DSN` 指向专用 `go_server_test`，为同一轮进程注入专用的 `JWT_SECRET`。预先核对测试端口未占用。不要切换用户或修改常用客户端配置。
2. 准备同一测试项目的一份成功导入和一条任务。实测用隔离库合成仓库、成功导入、文件及片段，随后用旧版 HTTP 接口另行创建真实排队任务。不连接 GitHub、不运行外部模型、发布器或消费进程。测试的是导入请求接收、幂等和持久化，异步消费另见 [Redis 和 Kafka 实测](./dependencies.md)。
3. 本次将 `REDIS_ADDR` 设为没有监听的 `127.0.0.1:1`。项目读取仍返回 200，仓库绑定由限流中间件返回 503 `RATE_LIMIT_UNAVAILABLE`。Trace 创建、追加和读取正常。为禁用模型，在演练进程内清空 `AI_BASE_URL`、`AI_MODEL`、`AI_API_KEY`。问答验证范围为路由、鉴权和禁用提示。假模型完整回答测试见[源码问答](./evidence.md)。
4. 在仓库根目录编译当前服务和 [MCP 联调工具](./mcp.md)，输出放到新建的临时目录。在旧版临时副本中只修改固定监听地址。下面的命令使用 PowerShell 7。

```powershell
$work = Join-Path ([IO.Path]::GetTempPath()) ('trace-rollback-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $work | Out-Null
go build -o (Join-Path $work 'api.exe') ./cmd/server
go build -o (Join-Path $work 'trace-mcp.exe') ./cmd/trace-mcp
go build -o (Join-Path $work 'trace-call.exe') ./scripts/trace-mcp
git archive --format=zip -o (Join-Path $work 'v1.zip') 3f7aaa6
Expand-Archive -LiteralPath (Join-Path $work 'v1.zip') -DestinationPath (Join-Path $work 'v1')
$main = Join-Path $work 'v1/cmd/server/main.go'
$raw = [IO.File]::ReadAllText($main)
if (-not $raw.Contains('r.Run(":8080")')) { throw '旧版监听入口有变化' }
[IO.File]::WriteAllText($main, $raw.Replace('r.Run(":8080")','r.Run("127.0.0.1:54384")'))
Push-Location (Join-Path $work 'v1')
try { go build -o (Join-Path $work 'api-old.exe') ./cmd/server } finally { Pop-Location }
```

本次旧服务来自 `3f7aaa6`。当时本地 `main` 为 `d7aebf9`。对比两个提交的 `cmd`、`internal`、`migrations`、`go.mod` 和 `go.sum`，差异只有尚未接入服务的 `internal/trace` 领域代码，两个提交均无 Trace HTTP 路由。实际启动旧版时仅将临时导出副本中的 `:8080` 限制在上述回环地址，工作区源文件不变。

## 复测和恢复

按表中顺序逐次运行服务，每次只保留本轮的一个监听进程。启动前设置 `SERVER_ADDR=127.0.0.1:54384`，给 `TRACE_ENABLED` 和 `TRACE_STREAM_ENABLED` 依次设置 `true/true`、`true/false`、`false/true`。运行 `& (Join-Path $work 'api.exe')`，每次切换后先核对 `GET /healthz` 和当前登录身份。第四阶段用 `api-old.exe`，第五阶段切回 `api.exe` 并恢复 `true/true`。

在独立联调终端按 [MCP 登录和队列说明](./mcp.md) 配置原服务地址、账号、项目、短期令牌和私有队列目录。使用 `trace_start`、`trace_node` 写入首批事件。按 [HTTP 契约](./api.md) 订阅流和轮询事件，收到并应用事件后再推进游标。关闭 Trace 前记录最后一条已确认的操作。

**本次演练捕获到一个容易误判的状态。** 关闭 Trace 后，`trace-call` 对 HTTP 404 以退出码 1 结束，结构化回执同时包含 `delivery=queued` 和 `code=HTTP_404`。首轮脚本把退出码 1 当成完全未接收，检查待发记录确认事件已写盘。完整复测改为同时检查结构化回执和 `list`，没有修改客户端。此时该会话暂停自动发送，后续同会话操作保留顺序。

```powershell
# 在已配置同一目标的联调终端中，先查看待发记录
& $traceMcp list

# 恢复新版并确认身份、项目和会话可访问后，退出占用队列写锁的进程
& $traceMcp flush
if ($LASTEXITCODE -ne 0) { throw '仍有待发记录，请核对状态码与服务端游标' }
& $traceMcp list
```

确认列表为空后，调用 `GET S/events?after_seq=3` 比对两条事件的原始操作编号，检查 `GET S/graph` 的版本和业务任务状态。遇到账号不一致、冲突或终态拒绝时，保留待发文件和原始操作编号，先核实原因。不要为绕过冲突而生成新的操作编号。
