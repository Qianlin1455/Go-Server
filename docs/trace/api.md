# Trace HTTP 接口

先用 v1 登录，将 Bearer JWT 放在 Authorization 请求头。默认地址为 `http://127.0.0.1:8080`。`B` 代表 `/api/v1/projects/:id/trace-sessions`，`S` 为 `B/:sid`。项目编号为正整数，会话编号为小写 UUID。每次写入只接受一个 [v1 事件](./protocol-v1.md)，Content-Type 为 application/json，上限 32 KiB。

| 方法 | 请求 | data |
|---|---|---|
| PUT | S，session.started | 首次 201，重复 200，含 seq、last_seq、duplicate、status |
| POST | S/events，其他事件 | 200，字段同上 |
| GET | B?limit=20&cursor=…&task_id=… | sessions 和可选 next_cursor，最多 100 条。游标原样返回，请勿自行拼装 |
| GET | S | id、标题、状态、agent、last_seq、时间和可选关联 |
| GET | S/events?after_seq=0&limit=100 | events、last_seq、has_more、status。严格大于游标，最多 200 条 |
| GET | S/graph | as_of_seq、nodes、edges、checks、status、agent 和可选关联及 summary |

成功返回 `{"code":"SUCCESS","data":…}`。数据库 ID 与序号在响应中均为十进制字符串，版本和行号为数字。创建时可选的 task_id、import_job_id 输入为正整数。读接口不能原封不动用来重试，发送方应保留原始请求。列表按更新时间及 ID 倒序返回，活跃会话可能跨页移动，刷新时从首页重新加载。

错误返回 `code` 和 `message`，请求编号见 X-Request-ID。400 校验失败，413 超限，401 需要登录，404 未找到或无权访问。409 按 OPERATION_CONFLICT、SESSION_CLOSED、PROJECT_READ_ONLY、INVALID_REFERENCE、NODE_CONFLICT 或 INVALID_TRANSITION 处理。503、504 或未收到回复时保留原始操作重试。重试回执中的 seq 指这次操作的原序号，last_seq 是当前进度。补读游标只推进至已处理的最后一条。
