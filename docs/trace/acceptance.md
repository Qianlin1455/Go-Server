# Go-Server v2.0 验收记录

下文保留 P5 的验收数据。[15.4 工作台回归](../../改动/15.4-工作台实机联调与回归.md)通过 300 个 Go 顶层测试、28 个前端单测、19 个浏览器用例及两次真实模型验证。加入蓝色 Rose 后，[15.6 复测](../../改动/15.6-让执行中节点共用动画.md)通过 33 个前端单测、21 个浏览器用例和第三次真实模型验证。

2026-12-29，Windows 11 amd64，Intel Core i9-14900HX，24 核 32 线程，系统可见内存 15.73 GiB。Go 1.27.1、MySQL 8.0.45、Redis 7.4.12、Kafka 4.4.0、Node.js 24.16.0、npm 11.13.0、Chromium 156.0.8078.4。基于 [P3–P4 提交 a2de4b4](https://github.com/Qianlin1455/Go-Server/commit/a2de4b42f3966d471f7e157cd9892b162ab10561)，最终受测代码 [1f0f756](https://github.com/Qianlin1455/Go-Server/commit/1f0f756326674d6daa645c52707845fc08c4d5c9)。后续说明文件和截图不改变运行代码。

## 回归结果

在与工作目录分离的 Git 索引副本执行。空库自动迁移到版本 18，dirty 为 0。全仓测试显式启用迁移和备份演练。Redis 故障实验用无持久化的独立容器，每次全仓测试另换空 Kafka，未使用开发库。

| 项目 | 结果 |
|---|---|
| `go test -json -p 1 ./... -count=1` | 121.42 秒。289 个顶层通过，0 失败，1 跳过。另有 843 个子测试通过，1 个子测试跳过。此轮在增加显式回放次数前执行，受测树 `fc011ecda5c2e8efa2a93e73db7df75d047ac599` |
| `go test -race -json -p 1 ./... -count=1` | 最终代码 183.91 秒。289 个顶层通过，0 失败，1 跳过。同一 Windows 子测试跳过，未发现竞态 |
| Worker 的 SIGTERM 子测试 | Windows 不支持相应跨进程信号。Linux amd64 交叉编译后在无外网的 MySQL 8.0.46 临时容器内单跑，1.11 秒通过。子进程停止领取任务并排空退出 |
| TestAskLiveModelSmoke | **跳过**。禁用外部模型调用。真实服务配置缺失返回 AI_DISABLED。有效回答、非法引用、断流和越权均由受控模型或测试客户端验证 |
| `go vet ./...` 和 `go build ./...` | 通过。日志新增回放次数字段后，相关 HTTP 与队列用例另连续跑 25 轮竞态检查 |
| 前端与交付 | 干净安装、16 项 Vitest 与 7 项 Playwright 通过。生产资源、两个程序、迁移共 47 份文件校验一致。包内 API 本机登录、双轮重放、同源浏览器与 MCP 工具调用通过 |

## 最低验收矩阵

| 场景 | 结果 | 依据和边界 |
|---|---|---|
| T01 双轮演示 | 通过 | [脚本](../../scripts/e2e/trace-replay.ps1) 10 条唯一事件、6 节点、5 层级边、1 调用边、1 未运行检查。重启后图不变 |
| T02 重试与冲突 | 通过 | [接口测试](../../internal/handler/trace_test.go) 分别确认同键异内容冲突、原序号回执、终态拒绝 |
| T03 并发 | 通过 | [多连接测试](../../internal/service/trace_concurrency_test.go) 20 路并发创建和同键追加，各只写一次。另一会话 50 路写入得到 2–51 |
| T04 故障注入 | 通过 | 插入完成后中止，事件和进度都回滚。丢掉已提交回执后复用操作 ID 得到原序号 |
| T05 隔离 | 通过 | 项目、任务关联、会话与流、[快照和节点问答](../../internal/handler/trace_evidence_test.go) 均检查归属。另用两个账号实测重登隔离 |
| T06 断开与追赶 | 通过 | [流测试](../../internal/handler/trace_stream_test.go) 从 4 读到 206。浏览器测试拆分 UTF-8、重复、错序、多页和降级，暂停时第 6 条不提前显示第 7 条 |
| T07 适配器恢复 | 通过 | [两次 Codex 实测](../../改动/06.4-两次真实调查与离线恢复实测.md)，三条离线记录跨进程补齐，401 暂停。错误账号另由 [SDK 队列测试](../../internal/tracemcp/queue_test.go)验证 |
| T08 空闲回收 | 通过 | 31 秒空闲后正常收取，3 次心跳，订阅归零。测试客户端关闭连接复用后进程 goroutine 5 → 6。浏览器亦实测 31 秒后更新 |
| T09 固定快照 | 通过 | [两版本和伪造引用](./evidence.md)用合成样本。实际浏览器另从本地 Git 的 d7aebf9 导入两个历史文件，定位到 Handler 86 与 Service 40–63 |
| T10 人工验收 | 通过 | [联调](../../web/tests/live.mjs) 实测无证据时不可完成，正式实验记录提交后确认完成，复盘读到 doing v2 → done v3。冲突与丢回执另用受控接口 |
| T11 开关与应用回滚 | 通过 | [五阶段实测](./rollback.md)。保持数据库 18。旧版副本仅修改回环监听地址。导入验证到 Outbox，项目问答验证禁用提示，另有[真实 Broker 与受控模型测试](./dependencies.md) |
| T12 无模型 | 通过 | 未配置模型的 API 可以采集、回放、打开源码并提示问答不可用。浏览器未自动发送问题或源码 |

## 延迟与限制

[后端三轮实测](./performance.md)每轮 10 个会话各有 1,000 条历史、预热后再追加 1,000 次。追加 P95 最高 36.27 ms，地图 P95 最高 29.56 ms。对照预算分别为 200 ms 和 1,000 ms。[浏览器实测](./workbench.md)用六节点会话各预热 3 次再测 25 次，包含 POST 和两帧等待，SSE 和轮询 P95 分别为 49 ms、2,016 ms。对照预算分别为 1,000 ms 和 3,000 ms。性能测量基于各文档标注的开发快照，不作为最终安装包的跨机器保证。

5,000 条规模的两个限制需要留意。同一会话多写竞争时可观察到 9 个等待事务，5,020 条历史上 10 路追加的正式三轮 P95 为 297.16–370.99 ms。前端 2,857 个节点的 Dagre 布局中位数为 268 ms，未计入绘制。后续可以按已提交序号缓存不可变投影，将大图布局移到后台线程。

## 怎样复测

先按[隔离依赖说明](./dependencies.md)准备独立实例。MYSQL_DSN 和 TEST_MYSQL_DSN 同时指向迁移至 18 的专用 go_server_test。以下两次全仓运行需分别使用无历史消息的独立 Kafka。迁移测试会自建临时 MySQL，要求 PATH 中有 mysqld、mysql、mysqldump 和 migrate。真实模型默认关闭。

```powershell
$env:TRACE_MIGRATION_TEST='1'
$env:AI_LIVE_TEST='0'
go test -p 1 ./... -count=1
# 切换至另一套空的测试 Broker 后再跑
go test -race -p 1 ./... -count=1
$env:TRACE_STREAM_IDLE_TEST='1'
go test -race ./internal/handler -run '^TestTraceStreamIdleAndMissedWake$' -count=1 -v
go vet ./...
go build ./...
```

浏览器复现步骤见[工作台手册](./workbench.md)。使用临时账号，不要在日常项目运行会创建任务、证据和测试会话的脚本。
