# Trace HTTP 性能实测

2026-12-29 在同一台 Windows 开发机测得，**10 个活动会话各有 1,000 条历史时，三轮追加 P95 最高 36.27 ms，地图 P95 最高 29.56 ms**。均达到[开发路线第 5.1 节](../Go-Server-v2.0改造方案与开发路线.md#release)的本机预算。另做的长会话并发实验显示，10 个请求同时追加到同一条会话时有明显排队。

## 测量条件

| 项目 | 本次环境 |
|---|---|
| 设备 | Intel Core i9-14900HX，24 核 32 线程，系统可见内存 15.73 GiB |
| 软件 | Windows 11 10.0.26300 amd64，Go 1.27.1，Gin 1.12.0，GORM 1.31.2，gorm.io/driver/mysql 1.6.0，go-sql-driver/mysql 1.8.1 |
| 存储 | 独立 MySQL 8.0.45，迁移至 000018，UTC。API 池最多 10 条连接，最多 2 条空闲连接 |
| API | 本机随机账号，真实登录、Bearer 鉴权和 Gin 路由，回环 HTTP，服务端和客户端均使用普通构建。API 未连接 Redis、Kafka 或模型，未启用 SSE |
| 测量版本 | 正式三轮使用同一二进制，构建信息为基线 `915ac3ccb770` 加当时工作区。已包含追加后通知代码。Git 对象编号为 [main.go](../../cmd/server/main.go) `027ac3120a34`、[trace.go 路由](../../internal/handler/trace.go) `41cb7909aeb4`、[TraceService](../../internal/service/trace.go) `81630b0f901c` |
| 二进制指纹 | SHA-256 `27A735D6B542103E02E45E458BB1A3ECAA3AC8AA547493C5F45522D83611D0C6` |

[数据准备](../../scripts/trace-bench/main.go)为每轮生成独立用户、项目与 11 个会话。批量写入[同一套长历史样本](../../internal/trace/tracetest)的非终态前缀，先用 Go 回放验证。10 个会话各有 999 条历史，另一会话有 4,999 条。各通过 HTTP 预热一次真实写入和一次读图，恰好达到 1,000 条和 5,000 条。数据准备及预热均不计时。

[计时逻辑](../../scripts/trace-bench/measure.go)从客户端发送 HTTP 请求前开始，读完整个响应正文后停止，再解析、校验结果。复用连接，禁用压缩。全部写操作使用独立 UUID 和合法的根节点检查事件。计时包含网络往返、数据库、回放及服务端序列化，不包括客户端构造参数、解析 JSON 或浏览器渲染。每轮分别排序，P95 取升序第 `ceil(0.95 × 样本数)` 项。各轮独立报告，不对百分位取平均。

## 三轮结果

每格均为 **P50 / P95**，单位毫秒。前两行分别是 10 个协程，每个协程固定一个会话，依次完成本阶段请求。每轮先读图，再追加。追加阶段每个会话从 1,000 条增长到 1,100 条。

| 测量场景 | 每轮请求 | 第 1 轮 | 第 2 轮 | 第 3 轮 | P95 预算 |
|---|---:|---:|---:|---:|---|
| 1,000 条历史，读图 | 100 | 24.45 / 29.56 | 23.62 / 28.39 | 19.88 / 24.45 | < 1,000 |
| 1,000 条起，追加 | 1,000 | 27.54 / 32.53 | 26.12 / 31.98 | 25.61 / 36.27 | < 200 |
| 5,000 条历史，单路读图 | 20 | 34.39 / 51.30 | 32.96 / 52.02 | 32.00 / 48.57 | 观察项 |
| 5,000 条起，单路追加 | 20 | 33.05 / 46.04 | 33.97 / 47.77 | 32.03 / 35.53 | 观察项 |
| 5,020 条起，10 路同时写同一会话 | 10 | 212.24 / 370.99 | 159.31 / 312.55 | 150.56 / 297.16 | 观察项 |

- 三轮各 1,000 次追加分别用时 2.81、2.71、2.72 秒。每次返回非重复回执，逐会话检查已有序号和上界，最后核对数据库事件数、最大序号和会话上界。10 个常规会话均停在 1,100，长会话停在 5,030。三轮均成功清理合成数据。
- 热点实验期间每 5 毫秒查询一次 MySQL `performance_schema.data_lock_waits`，按当前会话和表过滤。三轮都观察到最多 9 个事务同时等待。对照[写事务](../../internal/service/trace.go)，同一会话持行锁期间需要读历史并回放，竞争者必须等待。本实验没有把全部 HTTP 延迟都当成行锁等待时间。10 个样本的 P95 恰为最大值，不宜外推生产尾延迟。
- 未压缩地图响应均值由 145,608 字节增至 741,938 字节。通过 Windows `Get-Process` 读取 API 的工作集，启动后为 18.04 MiB，三轮结束时进程累计峰值分别为 43.29、44.38、46.95 MiB，最后一次当前工作集为 38.87 MiB。工作集包括运行时和已驻留代码，无法据此推算单会话 Go 堆占用。
- 正式测量前，在更早的本地构建（`c318254295ca` 加工作区）预跑了一轮。常规追加及读图 P95 为 29.35、25.77 ms。长会话单路追加及读图 P95 为 162.43、134.50 ms，10 路同会话写入 P95 达 1,111.82 ms。两次构建和机器负载不同，这组数据单独保留，不能据此归因于某项优化。

建议先保留现有实现。若实际负载集中在单个长会话，可先跟踪持锁区间内的分页读取、JSON 解码和回放各自占比，再评估按已确认序号缓存投影的收益。纯 Go 回放和 MySQL 读取的独立基线见 [03.4 记录](../../改动/03.4-验证查询索引并记录回放基准.md)。本页没有测量 SSE、轮询或页面绘制延迟。

## 在隔离环境复现

从仓库根目录打开两个 PowerShell 终端。两边均通过本地受控环境设置同一份 `TEST_MYSQL_DSN`，要求专用回环 IP、TCP 端口、库名 `go_server_test`、`parseTime=true` 和 UTC。先迁移至 000018，确认 54382 端口空闲。不要把开发库或生产库用于此实验。

**终端一**启动专用 API。

```powershell
if (-not $env:TEST_MYSQL_DSN) { throw '缺少隔离测试 DSN' }
$env:MYSQL_DSN = $env:TEST_MYSQL_DSN
$env:SERVER_ADDR = '127.0.0.1:54382'
$env:JWT_SECRET = [guid]::NewGuid().ToString('N') + [guid]::NewGuid().ToString('N')
$env:REDIS_ADDR = '127.0.0.1:1'
$env:AI_BASE_URL = $env:AI_MODEL = $env:AI_API_KEY = ''
$env:TRACE_ENABLED = 'true'
$env:TRACE_STREAM_ENABLED = 'false'
$env:GIN_MODE = 'release'
$server = Join-Path $env:TEMP ("trace-api-" + [guid]::NewGuid() + ".exe")
go build -o $server ./cmd/server
if ($LASTEXITCODE -ne 0) { throw 'API 构建失败' }
go version -m $server
Get-FileHash -Algorithm SHA256 -LiteralPath $server
& $server
```

**终端二**核对监听进程，运行三次独立测试。

```powershell
$env:TRACE_BENCH = '1'
$env:TRACE_BENCH_URL = 'http://127.0.0.1:54382'
$api = (Get-NetTCPConnection -State Listen -LocalPort 54382).OwningProcess
Get-Process -Id $api | Select-Object ProcessName, WorkingSet64, PeakWorkingSet64
go test ./scripts/trace-bench -count=1
$bench = Join-Path $env:TEMP ("trace-bench-" + [guid]::NewGuid() + ".exe")
go build -o $bench ./scripts/trace-bench
if ($LASTEXITCODE -ne 0) { throw '压测工具构建失败' }
1..3 | ForEach-Object {
    & $bench
    if ($LASTEXITCODE -ne 0) { throw '测量失败，请核对隔离实例与清理结果' }
    Get-Process -Id $api | Select-Object ProcessName, WorkingSet64, PeakWorkingSet64
}
```

工具只读取 `TEST_MYSQL_DSN`，显式开启后才会连接回环目标。若测试账号无法读取锁等待视图，命令会显示 `lock sampling unavailable`，此时没有可用的锁等待样本。正常返回或处理到中断信号时，工具按本次生成的 ID 反向清理事件、会话、项目和账号。强制结束进程可能留下测试数据，应直接回收一次性测试实例。完成后在终端一按 Ctrl+C 停止本次 API。
