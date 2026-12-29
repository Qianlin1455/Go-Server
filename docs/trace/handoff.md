# Go-Server v2.0 开发交接

P1–P5 的实现集中在 [PR #3](https://github.com/Qianlin1455/Go-Server/pull/3)。分支 `feat/trace-migration-03-1`，基于 `test/trace-replay-02-3`。开发路线中的 PR 编号是模块划分。完整启动见 [README](../../README.md)，验收结果与跳过项见[测试矩阵](./acceptance.md)。

- P2 先读 [MCP 接入与故障恢复](./mcp.md)，再对照[两次实际调查](../../改动/06.4-两次真实调查与离线恢复实测.md)。
- P3 可先看[浏览器演示与延迟](./workbench.md)，按序号跟到[服务端事件流](../../internal/handler/trace_stream.go)。
- P4 先核对[固定快照和引用规则](./evidence.md)，再看[任务复盘](../../改动/12.4-读取最新版本后确认完成任务.md)。
- P5 对照[性能记录](./performance.md)、[运行手册](./operations.md)、[备份](./migration.md)、[应用回滚](./rollback.md)和[发布说明](./release-v2.0.0.md)。
- 工作区以 `/app/` 为入口，演示使用 `/app/#/demo`。近期改动可从[自定义执行](../../改动/16.4-自定义根节点与接续上报.md)、[全流程实测](../../改动/16.5-从注册到源码复盘的实测.md)和[调用图布局](../../改动/16.6-层级图分支与调用箭头避让.md)读起。

**工作目录**　`E:\Go-Server`。P0 提交 `9b60611`，基于 `main` 的 `d7aebf9`。02.1–02.2 已随 [PR #1](https://github.com/Qianlin1455/Go-Server/pull/1) 合并，02.3 从 `3f7aaa6` 建立 `test/trace-replay-02-3` 分支。接手先运行 `git status -sb` 和 `git log -3 --oneline`，以现场状态为准，保留尚未提交的改动。

## 按这个顺序阅读

1. [开发路线](../Go-Server-v2.0改造方案与开发路线.md#learn-p1) 中的阶段清单，按需打开[分步笔记](../../改动/README.md)。
2. [本项目事件协议](./protocol-v1.md) 和 [10 条演示事件](../Go-Server-v2.0-trace-demo.json)，以这两份文件作为实现和验收依据。
3. [P0 基线](./baseline.md) 记录了 v1 回归和隔离测试环境。现在最新迁移为 000018，验证数据库功能时使用单独的测试实例。

## 参考项目与源码入口

[alaala-daka/MindTrail](https://github.com/alaala-daka/MindTrail) 展示了如何把编码 Agent 上报的事件组织成可交互的任务地图。以下链接固定到 [7901980](https://github.com/alaala-daka/MindTrail/tree/790198058b863c825fe26ec0bb2426fd632ba830)，便于后续按相同版本复核。先读当前阶段对应的一行即可。

| 开发阶段 | MindTrail 阅读入口 | 在 Go-Server 中要解决的问题 |
|---|---|---|
| P1 · PR 02 | [事件协议](https://github.com/alaala-daka/MindTrail/blob/790198058b863c825fe26ec0bb2426fd632ba830/protocol/v1.md)、[事件投影](https://github.com/alaala-daka/MindTrail/blob/790198058b863c825fe26ec0bb2426fd632ba830/src/domain/project.ts)、[投影测试](https://github.com/alaala-daka/MindTrail/blob/790198058b863c825fe26ec0bb2426fd632ba830/src/domain/project.test.ts) | 一条事件如何改变节点和连线？如何证明分段回放与从头回放一致？ |
| P1 · PR 03–04 | [本地网关](https://github.com/alaala-daka/MindTrail/blob/790198058b863c825fe26ec0bb2426fd632ba830/protocol/local-gateway.md)、[存储层](https://github.com/alaala-daka/MindTrail/blob/790198058b863c825fe26ec0bb2426fd632ba830/src-tauri/src/gateway/store.rs) | 怎样在事务内分配序号、识别重试，并从上一次已确认的位置继续读取？ |
| P2 · Agent 接入 | [MCP 工具](https://github.com/alaala-daka/MindTrail/blob/790198058b863c825fe26ec0bb2426fd632ba830/src-tauri/src/producer/tools.rs)、[stdio](https://github.com/alaala-daka/MindTrail/blob/790198058b863c825fe26ec0bb2426fd632ba830/src-tauri/src/producer/mcp_stdio.rs)、[待发队列](https://github.com/alaala-daka/MindTrail/blob/790198058b863c825fe26ec0bb2426fd632ba830/src-tauri/src/producer/queue.rs) | 工具调用何时算排队、何时算提交？断线如何补发？ |
| P3 · Web 工作台 | [图画布](https://github.com/alaala-daka/MindTrail/blob/790198058b863c825fe26ec0bb2426fd632ba830/src/graph/GraphCanvas.tsx)、[布局](https://github.com/alaala-daka/MindTrail/blob/790198058b863c825fe26ec0bb2426fd632ba830/src/graph/layout.ts) | 如何切换层级和调用视图，保留节点选择和视角？ |
| P4 · 节点问答 | [源码定位](https://github.com/alaala-daka/MindTrail/blob/790198058b863c825fe26ec0bb2426fd632ba830/src-tauri/src/semantic/source.rs)、[证据组织](https://github.com/alaala-daka/MindTrail/blob/790198058b863c825fe26ec0bb2426fd632ba830/src-tauri/src/semantic/agent_evidence.rs) | 如何把选中节点关联到有权限读取、可核验的固定版本源码？ |

**实现边界**　沿用 Go-Server 的 Go、Gin、GORM、MySQL 和 JWT，使用自己的事件名称与 HTTP 契约。MindTrail 的 Rust、Tauri、SQLite 和协议字段仅供对照。项目中的业务任务和一次 Agent 执行分开管理，执行结束不能自动验收业务任务。

## 02.1 已完成 · 单条事件从 JSON 到 Go 领域对象

1. [事件与载荷](../../internal/trace/event.go) 用统一的外层字段标识一次操作。以第 7 条为例，`demo-07` 是操作 ID，`ask-api` 是节点 ID。两种 ID 使用不同的 [Go 命名类型](../../internal/trace/types.go)，防止误传。事件在会话内的顺序以后由服务端分配。
2. [DecodeEvent](../../internal/trace/decode.go) 先解码外层，暂存原始 `payload`，再按 `type` 选择具体结构体。因此即使 `payload` 在 `type` 前面，仍能严格检查它的字段。文件行号使用指针，能区分省略和显式传零。
3. [字段校验](../../internal/trace/validate.go) 可以独立确认第 7 条的边类型是 `calls`、两端 ID 已填写。要确认两个节点确实存在并且 `handler-file` 是文件，必须知道之前发生了什么，这项检查由 02.2 的 `Apply` 负责。
4. [SessionState](../../internal/trace/state.go) 用 map 按 ID 找节点，切片保留边和检查记录的顺序。通过来源序号可以查回创建节点、引入连线或报告检查的事件。多次同名检查要保留历史。

在仓库根目录运行 `go test ./internal/trace -count=1 -cover` 和 `go vet ./internal/trace`。单独运行 `go test ./internal/trace -run '^TestDecodeEventDemo$' -v -count=1` 可逐条核对 10 个样例的类型和重新编码结果。这些测试还没有应用事件或生成地图。

## 02.2 已完成 · 从事件重建地图

- [Apply](../../internal/trace/apply.go) 在独立快照上应用一条事件，[Replay](../../internal/trace/replay.go) 从空状态重建有序历史。两者共用 `projection.advance`。节点与连线的处理在 [graph.go](../../internal/trace/graph.go)。
- [回放验收测试](../../internal/trace/replay_test.go) 已覆盖第 6、7、10 条、缺少父节点和终态追加。运行 `go test ./internal/trace -run '^TestReplay' -count=1 -v`，或查看[改动与面试复习记录](../../改动/README.md)。

## 02.3 已完成 · 逐条验证与异常测试

- [TestReplayDemo](../../internal/trace/replay_test.go) 逐条核对 10 个回放位置。用 [OrderedNodes](../../internal/trace/state.go) 按创建顺序比较节点，边和检查按上报顺序比较。单独定位第 8 条可运行 `go test ./internal/trace -run '^TestReplayDemo$/^demo-08$' -count=1 -v`。
- [图测试](../../internal/trace/graph_test.go) 检查层级无环，允许调用与导入成环。`assertRejected` 统一核对单步失败时状态不变、完整回放失败时返回空状态及首个出错位置。详见[02.3 分步记录](../../改动/02.3-逐条验证事件回放与异常处理.md)。

## 02.4 已完成 · 全部切分点的回放一致性

- [切分点测试](../../internal/trace/replay_split_test.go) 将原来的第 6 条到第 7 条对照扩展到演示数据的 11 个切分点和扩展数据的 15 个切分点。每次 `Apply` 后与独立的 `Replay` 结果比较，结束后回查历史快照。扩展数据还覆盖了重复连线、同名检查和失败终态。
- 运行 `go test ./internal/trace -run '^TestReplay(All|Extended)Splits$' -count=1 -v` 可分别查看 26 个切分点，运行 `go test ./internal/trace -count=1` 可检查整个包。详见[02.4 总览与故障实验](../../改动/02.4-验证分段回放与从头回放一致.md)。
- 02.3 和 02.4 对应 [PR #2](https://github.com/Qianlin1455/Go-Server/pull/2)。路线中的 PR 02 纯 Go 领域模型已完成。

## 03.1 已完成 · 会话与事件的 MySQL 迁移

- 从 `02483eb` 建立 `feat/trace-migration-03-1` 分支。[000018](../../migrations/000018_create_trace_sessions_events.up.sql) 新建 `trace_sessions` 和 `trace_events`。操作编号使用 `utf8mb4_0900_bin` 保留末尾空格，需要 MySQL 8.0.17 及以上。使用 UTC 连接。
- [数据库约束测试](../../internal/database/trace_schema_test.go) 需要设置 `TEST_MYSQL_DSN` 指向已升级的 `go_server_test`。运行 `go test ./internal/database -run '^TestTraceSchema$' -count=1 -v`，确认没有跳过。测试数据在同一事务内回滚。迁移回退会删除全部 Trace 历史，只在一次性实例演练。详见[03.1 分步记录](../../改动/03.1-给会话和事件建表.md)。

## 03.2 已完成 · 会话与事件仓储层

- [持久化模型](../../internal/model/trace.go) 映射两张表。[会话仓储](../../internal/repository/trace_session.go) 使用 `TraceScope` 限定用户、项目和会话。创建时检查可选任务所属项目，列表按 `updated_at DESC, id DESC` 翻页。加锁查询需在调用方事务内执行。
- [事件仓储](../../internal/repository/trace_event.go) 支持按操作编号查询已有记录。将 `Apply` 的 `LastSeq` 和 `Status` 传给 `AppendTraceEvent`，调用方必须把错误返回给 `repository.Transaction`。事件分页只读已确认的上界以内，序号缺失会报错。多页回放需复用同一个可重复读事务。
- 指向隔离的 `go_server_test`，运行 `go test ./internal/repository -run '^TestTrace' -count=1 -v`。详见 [03.2 仓储层总览](../../改动/03.2-用仓储层读写会话和事件.md)和[多连接实验](../../改动/03.2.4-用独立连接验证行锁和回滚.md)。03.1 和 03.2 对应 [PR #3](https://github.com/Qianlin1455/Go-Server/pull/3)。

## 03.3 已完成 · 空库安装和旧数据升级验证

- [TestTraceMigration](../../internal/database/trace_migration_test.go) 需要本机提供 `mysqld` 和带 MySQL 驱动的 `migrate`。在新的 PowerShell 终端先运行 `$env:TRACE_MIGRATION_TEST = '1'`，再运行 `go test ./internal/database -run '^TestTraceMigration$' -count=1 -v`。确认没有跳过。测试会[自行启动一次性 MySQL](../../internal/database/trace_mysql_test.go)，不用现有 DSN。
- 空库安装到 18，与版本 17 写入[旧业务样本](../../internal/database/testdata/trace_v17.sql)后升级的 Trace 表定义一致。临时库升级、回退和重新升级时，逐次对照 13 张旧表共 25 条记录。回退会丢失 Trace 历史。详见 [03.3 验收记录](../../改动/03.3-验证空库安装和旧数据升级.md)。

## 03.4 已完成 · 索引与回放基准

[实测记录](../../改动/03.4-验证查询索引并记录回放基准.md)覆盖事件首尾页、项目列表和操作键。五次基准中位数为 17,665、159,553、1,281,110 ns/op。

## 04 已完成 · 事件追加与 HTTP 回放

[六个接口](./api.md)和[双轮演示脚本](../../scripts/e2e/trace-replay.ps1)已验证。重启后复用原会话与操作编号，图和事件数不变。并发与故障注入见 [04.5](../../改动/04.5-用并发连接验证幂等与回滚.md)。
