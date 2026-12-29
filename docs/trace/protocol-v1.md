# Trace 事件协议 v1

P1 已实现 [单条事件解码和校验](../../internal/trace/decode.go)、[单步更新](../../internal/trace/apply.go) 和 [内存回放](../../internal/trace/replay.go)。[HTTP 接口](./api.md)已在私有组注册。参见 [改造方案](../Go-Server-v2.0改造方案与开发路线.md)、[固定样例](../Go-Server-v2.0-trace-demo.json) 和 [基线记录](./baseline.md)。

## 一次执行的边界

一次 Agent 执行对应一个 `session_id`。由客户端生成小写 UUID 并持久化。一个业务任务可以有多次执行，也可以先创建不关联任务的会话。服务端按 JWT 用户和项目检查权限，忽略身份声明的做法容易掩盖客户端错误，因此拒绝请求中的 `user_id`。会话进入终态时，业务任务、证据、版本号和审计都保持原状。

样例外层的 `description / reference / expected` 仅供测试使用。把 `session_id` 放入路径，按数组顺序每次只提交 `events` 中的一个对象。`reference.revision_sha` 标明样例来源，不会自动绑定快照。文件位置属于 Agent 上报的线索，只有核对对应快照后才能作为源码引用。

## 写与读

设 `S = /api/v1/projects/:id/trace-sessions/:sid`，其中 `:id` 是当前用户拥有的项目，`:sid` 为会话 UUID。请求使用 Bearer JWT。写入使用 JSON，单条请求上限 32 KiB。

| 请求 | 成功行为 |
|---|---|
| `PUT S` | 只接受 `session.started`。首次创建返回 201，分配序号 1。完全相同的重试返回 200 |
| `POST S/events` | 追加一个非开始事件，返回 200 和操作回执 |
| `GET S` | 返回执行状态、关联信息、最后活动时间和 `last_seq` |
| `GET /api/v1/projects/:id/trace-sessions` | 按最近活动倒序列出会话，用更新时间和 ID 做游标 |
| `GET S/events?after_seq=0&limit=100` | 按序号升序返回游标之后的事件、`last_seq` 和 `has_more`，每页最多 200 条 |
| `GET S/graph` | 返回 `nodes / edges / checks / status / as_of_seq`，图和上界来自同一读快照 |

**请求示例**（第 7 条）

```json
{
  "v": 1,
  "operation_id": "demo-07",
  "type": "edge.added",
  "payload": {
    "from": "ask-api",
    "to": "ask-service",
    "kind": "calls",
    "location_id": "handler-file"
  }
}
```

**会话结束后重发第 7 条的预期回执**

```json
{"code":"SUCCESS","data":{"seq":"7","last_seq":"10","duplicate":true}}
```

`operation_id` 是会话内唯一、区分大小写的非空 ASCII 字符串，最多 64 字符。服务端分配 `seq` 和入库时间。API 将数据库大整数 ID 与序号输出为十进制字符串。样例 `expected` 中的数字仅用于本地断言。

## 事件的前置条件和效果

外层仅允许 `v / operation_id / type / payload`，其中 `v` 为整数 1。按类型严格解析 payload，字段名区分大小写，拒绝未知字段、重复键和尾随 JSON。下表带问号的字段可省略，显式 `null` 会被拒绝。必填文本不能全为空白。标题最长 200 个 Unicode 码点，摘要最多 2 KiB。可选的 `task_id` 使用正整数，解码为 `uint64`。

| 类型 | payload | 状态变化 |
|---|---|---|
| `session.started` | `title, agent, task_id?, import_job_id?` | 创建 `root` 并进入 `running`。任务应属于同一用户和项目。可指定同用户同项目的成功导入任务，版本由服务端读取 |
| `node.added` | `id, kind, parent_id, label` | 节点 ID 在会话内唯一。父节点必须先存在，自动增加一条父指向子的 `contains` 边。类型限 `feature / api / symbol / file` |
| `edge.added` | `from, to, kind, location_id?` | 两端须存在，`kind` 为 `calls / imports`。定位节点须为文件。调用图允许环。按端点、类型和位置去重显示 |
| `check.reported` | `node_id, name, result, summary` | 引用已存在节点，追加 `passed / failed / not_run`，保留历史。“未运行”与“无记录”分别展示 |
| `node.status_changed` | `id, status` | 仅更新功能节点。初始 `running`，可转 `blocked` 或 `done`，`blocked` 可恢复 `running` |
| `session.finished` | `outcome, summary` | 执行进入 `completed / failed / cancelled`，保留未完成节点和检查结果。终态拒绝新事件 |

文件节点另需 `path, action`，操作限 `read / create / modify / delete`。只接受仓库内相对路径。校验时同时识别正斜杠和反斜杠，拒绝绝对路径、冒号、空路径段、`.`、`..` 和控制字符，保留上报原文。`line_start / line_end` 是从 1 开始的闭区间，起点不能大于终点。创建或删除时无法定位可同时省略。避免上报密钥、完整源码和未处理的命令输出。

## 顺序、幂等与错误

1. 先验身份和资源归属。创建会话及首事件使用同一事务。并发创建冲突时重读并比较已提交的首事件。
2. 追加时锁定会话行，先查 `(session_id, operation_id)`。按类型解析后比较 `v / type / payload`，忽略对象键顺序。内容相同返回原序号，内容不同返回 `409 OPERATION_CONFLICT`。重试确认优先于终态拒绝。
3. 对新操作验证状态、引用和转移。事务内分配 `last_seq + 1`，写入事件并更新会话。失败回滚且不占号。提交后才确认并通知。
4. 增量读取仅推进到成功应用的最后一条。第 1 页收到 1–3、服务端上界为 10 时，下一页使用 `after_seq=3`。遇到跳号从最后确认位置补读。

| 错误 | 处理 |
|---|---|
| 400 格式或版本错误、413 过大 | 修正输入 |
| 401 未认证、404 资源不存在或越权 | 重新认证或核对项目，禁止自动切换账号补发 |
| 409 `INVALID_REFERENCE / NODE_CONFLICT / INVALID_TRANSITION / SESSION_CLOSED / OPERATION_CONFLICT` | 保留原操作，检查依赖和当前状态，不盲目生成新 ID |
| 503、504 或回执丢失 | 使用相同操作 ID 和完整原内容重试 |

## P1 回放断言

纯 Go 回放的输入是同一会话内已按序排列、已排除传输重试的事件。`Replay(nil)` 返回零值状态。`Apply` 每成功接受一条事件，`LastSeq` 增加 1，失败返回原状态与错误。`Replay` 在第一个错误处停止，返回空状态与包含输入位置的错误。两者共用事件规则，不解析 `operation_id` 中的数字。两个不同操作上报同一条关系时，保留第一次出现的边及来源序号，两个操作都计入序号。

| 序号 | 操作 | 累计节点 / 层级边 / 调用边 | 可见结果 |
|---|---|---|---|
| 1 | 开始调查 | 1 / 0 / 0 | 根节点运行中 |
| 2 | 登记证据检查功能 | 2 / 1 / 0 | 功能运行中 |
| 3 | 登记问答接口 | 3 / 2 / 0 | 接口属于该功能 |
| 4 | 登记 `AskService.Ask` | 4 / 3 / 0 | 方法与接口同属一个功能 |
| 5 | 登记 Handler 文件 | 5 / 4 / 0 | 调用点位于第 86 行 |
| 6 | 登记 Service 文件 | 6 / 5 / 0 | 可看到第 40–63 行位置，尚无调用边 |
| 7 | 连接接口和方法 | 6 / 5 / 1 | 边指向 Service，位置引用 Handler 文件 |
| 8 | 记录未运行测试 | 6 / 5 / 1 | `not_run=1` |
| 9 | 完成功能 | 6 / 5 / 1 | 功能 `done`，会话仍在执行 |
| 10 | 结束调查 | 6 / 5 / 1 | `completed`，测试仍未运行，业务任务更新数为 0 |

02.2 已实现 [TestReplayDemo、TestReplayInvalidReference 和 TestReplayAfterFinish](../../internal/trace/replay_test.go)。[HTTP 复测](../../scripts/e2e/trace-replay.ps1)和[并发实测](../../internal/service/trace_concurrency_test.go)覆盖重发不新增、同键冲突、重试首事件与中途写失败。流、文件和问答路径见 [API](./api.md)。
