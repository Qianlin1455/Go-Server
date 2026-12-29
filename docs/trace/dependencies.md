# v1 回归 · Redis 故障与导入重复投递

在 Windows amd64、32 个逻辑处理器、约 16 GiB 内存上，使用 Go 1.27.1、Docker Engine 29.8.2、MySQL 8.0.45、Redis 7.4.12 和 Kafka 4.4.0。2026-12-29 工作区执行以下 8 个顶层测试，全部通过，含 Go 编译与启动耗时共 25.85 秒。这里只报告依赖相关用例。

## 结果与证据

| 用例 | 验证方式与实测结果 |
|---|---|
| [项目读取](../../internal/service/project_cache_recovery_test.go)和 [Redis 集成](../../internal/cache/redis_test.go) | 专用 Redis 停机后回源 MySQL，重启后原客户端重连，回填并命中。五次读取的累计 SELECT 数为 1、1、2、3、3 |
| [绑定限流](../../internal/midware/rate_limit_test.go) | 模拟限流器返回 Redis 错误，`repo_bind` 中间件返回 503。此项没有访问 GitHub |
| [创建导入](../../internal/service/import_job_concurrency_test.go) | 真实 Redis 正常和本机不可达地址两种条件下各并发 50 次，每组返回同一个任务编号，数据库各只有 1 个新任务、1 条 Outbox |
| [HTTP 幂等](../../internal/handler/import_handler_test.go) | 首次创建 202，同键同内容 200 且编号相同，同键改内容 409，跨项目 404 |
| [重复消费](../../internal/consumer/handler_integration_test.go) | 向 Consumer Handler 模拟投递同一请求 10 次，使用真实 Runner 和 MySQL、假执行器和模拟消费组。执行器只运行 1 次，持久化 1 份结果，10 个偏移均确认 |
| [真实 Kafka 死信](../../internal/consumer/kafka_dlq_integration_test.go) | 用空 Broker 投递损坏的 JSON，核对死信中的来源、原始字节、失败原因，随后验证消费组已提交原偏移量加一 |

导入任务和 Outbox 在同一数据库事务写入。发布到 Kafka 之后，消费方按任务状态领取工作，重复到达时可以确认消息而不重复生成结果。这里分别验证了重复消费逻辑和真实 Broker 上的死信路径。Redis 缓存故障时项目读取可以回源，绑定接口的限流器则拒绝请求。Trace 写入只依赖已鉴权的请求与 MySQL 事务。

## 复测

先按 [P0 隔离设置](./baseline.md) 准备单独的 `go_server_test` 和两台一次性 Redis，本次将 MySQL 迁移至 18。确认 6379、6380、39087 及容器名均未被其他服务占用。旧测试会真实停启指定容器，必须使用新建的测试实例。6380 上的容器名固定为 `go-server-redis-recovery`，用 `redis-server --save "" --appendonly no` 关闭它的 RDB 和 AOF，避免重启后保留旧缓存。不要改变业务 Redis 的持久化设置。

Kafka 采用 `apache/kafka:4.4.0` 单节点模式，宿主机监听和对外通告均为 `127.0.0.1:39087`，副本数 1。仅供该轮测试使用，运行后换新的空实例再做全仓回归。不要通过清空共享主题满足测试前置条件。

```powershell
$env:TEST_REDIS_ADDR = '127.0.0.1:6379'
$env:REDIS_ADDR = $env:TEST_REDIS_ADDR
$env:TEST_REDIS_RESTART_ADDR = '127.0.0.1:6380'
$env:TEST_REDIS_RESTART_CONTAINER = 'go-server-redis-recovery'
$env:TEST_KAFKA_BROKER = '127.0.0.1:39087'
$env:AI_LIVE_TEST = '0'
$cases = '^Test(RedisCacheIntegration|GetProject_RedisRestartRecovery|CreateImportJob_(WithRedisGate|RedisUnavailable)|RateLimit_RedisUnavailable|Handler_DuplicateEvent10Times_OneResult|Consumer_RealKafkaDeadLetter|ImportHandler_HTTPIdempotency)$'
go test -p 1 ./internal/cache ./internal/service ./internal/midware ./internal/consumer ./internal/handler -run $cases -count=1 -v
```

核对八条顶层 `PASS`，不可把 `SKIP` 计作通过。测试结束后按本次创建的容器 ID 和专用标签核对归属，只清理对应实例及临时卷。
