# Go-Server v2.0 · P0 开发基线

2026-12-28 在 Windows amd64 完成 P0 核验。分支 `feat/trace-core` 从干净的 `main` 创建，起点为 [d7aebf9](https://github.com/Qianlin1455/Go-Server/commit/d7aebf9dec0bb9ffeb91425c4736e92926eab73e)。v1 的业务实现及迁移保持原样。

[开发路线](../Go-Server-v2.0改造方案与开发路线.md) · [事件协议](./protocol-v1.md) · [演示数据](../Go-Server-v2.0-trace-demo.json)

## 本次结果

| 检查 | 结果 |
|---|---|
| 01.1–01.2 仓库 | 从 main 分支建本地开发分支。基线最新迁移为 `000017_create_source_snapshot` |
| 01.3 隔离环境 | Go 1.27.1、Docker Engine 29.8.2、MySQL 8.0.46、Redis 7.4.12、apache/kafka:4.4.0。空库从 1 迁移至 17，`migrate version` 返回 17 |
| 01.4 全仓回归 | 最终 `go test -json -p 1 ./... -count=1` 退出码 0。15 个含测试的包通过，7 个包无测试。顶层用例 218 通过、1 跳过、0 失败。另有 1 个子测试跳过 |
| 01.4 业务流程 | [业务脚本](../evidence/business-flow/business-flow.py) 共 24 个 HTTP 请求，全部符合断言。覆盖两个账号的注册和登录、项目、会话、消息、任务、证据、分页、复盘及跨用户隔离 |
| 01.4 导入与问答 | `TestImportHandler_HTTPIdempotency`、`TestConsumer_RealKafkaDeadLetter`、`TestAskHTTPEndToEnd` 均通过。Kafka 使用真实隔离 Broker，问答使用本机模拟模型服务。未执行外部 GitHub 仓库全量导入或真实模型请求 |
| 01.5 契约 | 已核对样例的 10 个操作 ID、父子关系、调用位置与结束状态。离线按 ID 去重重放两遍得到 10 条记录、6 个节点、5 条层级边、1 条调用边，`not_run=1`。数据库幂等和 Trace HTTP 接口留给 P1 实现与验证 |

### 已知环境差异

- 首轮 217 个顶层测试通过、1 个跳过、1 个失败。`TestGetProject_RedisRestartRecovery` 要求专用 Redis 重启时清空缓存。默认容器保留了缓存，触发 [重启断言](../../internal/service/project_cache_recovery_test.go#L206-L213)。仅重建本次专用容器，关闭 RDB 和 AOF。单项通过后换用全新的空 Kafka Broker，重跑全仓通过。保留正式环境的持久化配置。
- `TestAskLiveModelSmoke` 未启用。`TestRunner_ForcedProcessExitRecovery/SIGTERM_stops_claiming` 因 Windows 无法按该测试要求向另一个进程发送 SIGTERM 而跳过。未运行 race、性能基准或 Linux 补测。
- 业务脚本经临时 Go build overlay 将 `cmd/server` 最后的监听调用换成 `httptest.NewServer(r)`，绑定本机随机回环端口，运行脚本后自动关闭。使用真实 Gin 路由与隔离 MySQL。全仓回归没有使用 overlay。
- 脚本验证了 `todo → done`、没有正式证据、仅有草稿和过期版本均返回 409。合法状态更新返回 204，复盘显示最终版本 3、2 条证据、2 条审计。另一账号读取复盘或项目任务列表均返回 404。

## 复现条件和命令

在新 PowerShell 终端进入仓库根目录。使用一次性实例，避免读取日常开发库的 DSN。以下端口是本次测试配置，端口占用时不要覆盖已有服务。测试完成后本次容器及数据不保留。

| 依赖 | 复现条件 |
|---|---|
| MySQL | 仅监听回环地址 34087，预建空库 `go_server_test`。部分测试强制核对库名，两个 DSN 指向同一测试库 |
| Redis | 主测试实例使用回环 6379，部分旧测试固定连接该端口。另起名为 `go-server-redis-recovery` 的一次性容器，回环 6380，启动参数为 `redis-server --save "" --appendonly no`，测试会停止并重启该容器 |
| Kafka | 独立单节点，客户端和 advertised listener 使用 `127.0.0.1:39087`，副本数 1。真实死信测试要求两个导入主题无旧消息，每次完整复测都要换用空 Broker |

下面的 `P0_MYSQL_PASSWORD` 由专用测试环境提供，使用适用于 DSN 和 URL 的临时字母数字密码。先确认所有依赖均指向隔离实例。

```powershell
if (-not $env:P0_MYSQL_PASSWORD) { throw '缺少专用测试库密码' }
$db = "root:$($env:P0_MYSQL_PASSWORD)@tcp(127.0.0.1:34087)/go_server_test"
$env:TEST_MYSQL_DSN = "${db}?charset=utf8mb4&parseTime=True&loc=UTC"
$env:MYSQL_DSN = $env:TEST_MYSQL_DSN
$env:TEST_REDIS_ADDR = '127.0.0.1:6379'
$env:REDIS_ADDR = $env:TEST_REDIS_ADDR
$env:TEST_REDIS_RESTART_ADDR = '127.0.0.1:6380'
$env:TEST_REDIS_RESTART_CONTAINER = 'go-server-redis-recovery'
$env:TEST_KAFKA_BROKER = '127.0.0.1:39087'
$env:JWT_SECRET = [guid]::NewGuid().ToString('N')
$env:AI_LIVE_TEST = '0'
migrate -path migrations -database "mysql://${db}?multiStatements=true" up
if ($LASTEXITCODE -ne 0) { throw '测试库迁移失败' }
migrate -path migrations -database "mysql://${db}?multiStatements=true" version
go test -json -p 1 ./... -count=1 > "$env:TEMP\go-server-p0-results.jsonl"
if ($LASTEXITCODE -ne 0) { throw '请检查测试结果中的 fail 项' }
```

另用接入测试库的本机服务验证业务流程，`P0_HTTP_BASE` 指向该实例（含协议和端口）。脚本会写入测试数据。

```powershell
if (-not $env:P0_HTTP_BASE) { throw '缺少隔离服务地址' }
python docs/evidence/business-flow/business-flow.py $env:P0_HTTP_BASE
```

## P1 起点

先用 [第 6 条和第 7 条事件](./protocol-v1.md#p1-回放断言) 验证图从无调用边到出现一条调用边的变化。离线夹具统一读取 `docs/Go-Server-v2.0-trace-demo.json`，避免维护两份。后续迁移编号在开发时重新核对。
