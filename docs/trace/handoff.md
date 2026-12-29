# Go-Server v2.0 开发交接 · P1 PR 02

**工作目录**　`E:\Go-Server`，本地分支 `feat/trace-core`。P0 提交 `9b60611`，基于 `main` 的 `d7aebf9`。接手先运行 `git status -sb` 和 `git log -3 --oneline`，以现场状态为准，保留尚未提交的改动。

## 按这个顺序阅读

1. [开发路线](../Go-Server-v2.0改造方案与开发路线.md#learn-p1) 中的 PR 02，核对 02.1–02.4 的范围。
2. [本项目事件协议](./protocol-v1.md) 和 [10 条演示事件](../Go-Server-v2.0-trace-demo.json)，以这两份文件作为实现和验收依据。
3. [P0 基线](./baseline.md)。原有业务和数据库迁移均未改动，临时依赖已清理。PR 02 可以直接用 Go 单测开发。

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

## 下一步 · 02.3–02.4

- 复用 [decodedDemo](../../internal/trace/replay_test.go) 加载固定样例。现有测试验证了关键位置，下一步补齐所有前缀的表驱动断言，按创建顺序输出节点供快照比较。
- 逐条断言样例结果。第 6 条后只有层级边，第 7 条后出现 1 条调用边。第 10 条后有 6 个节点、5 条层级边、1 条调用边，会话 `completed`，仍保留 1 条 `not_run`。
- 覆盖重复节点 ID、无效引用、非法状态、越界路径、未知字段、尾随 JSON 以及失败后状态不变。父子层级不能成环，调用边允许成环。对每个切分点比较分段与完整回放。
- 运行 `go test ./internal/trace -count=1`，按实际结果更新 02.1–02.4。事务幂等、数据库迁移和 HTTP 路由留给 PR 03–04。MCP 与前端各自按后续阶段推进。
