# Trace 迁移、备份与恢复演练

**优先回滚应用并保留版本 18 的表。** [000018 升级](../../migrations/000018_create_trace_sessions_events.up.sql) 新增 `trace_sessions`、`trace_events`，旧应用可以继续使用原来的 13 张业务表。[000018 回退](../../migrations/000018_create_trace_sessions_events.down.sql) 会删除两张新表及其中全部历史。重新执行升级只能得到空表。

## 在独立副本上复现

准备 Go、MySQL 8.0.17 以上的 `mysqld`、`mysqldump`、`mysql` 和带 MySQL 驱动的 `migrate`。从仓库根目录运行以下 PowerShell 命令。

```powershell
$env:TRACE_MIGRATION_TEST = '1'
go test ./internal/database -run '^TestTraceBackupRestore$' -count=1 -v
go test -race ./internal/database -run '^TestTrace(BackupRestore|Migration)$' -count=1 -v
```

两条命令均不使用现有 DSN。[启动工具](../../internal/database/trace_mysql_test.go) 创建临时数据目录、随机凭据和回环端口，核对服务器实际数据目录后才执行 DDL。每个顶层测试独立启动实例。结束时临时凭据、数据库和 SQL 备份随测试目录一起清理。未设置开关会显示 `SKIP`。

[备份测试](../../internal/database/trace_backup_test.go) 的三个数据库在同一台临时服务器上，分别保留不同阶段的副本。

| 顺序 | 操作 | 核对内容 |
|---|---|---|
| 1 | 创建 `backup_source`，迁移到 17，装入[合成样本](../../internal/database/testdata/trace_v17.sql) | 13 张业务表共 25 行。保存表定义、列顺序和全部字段 |
| 2 | 用 `mysqldump` 备份 17，用 `mysql` 恢复到新建的 `backup_upgrade` | 版本 17、`dirty=false`，旧表与原始样本一致 |
| 3 | 仅对 `backup_upgrade` 执行 `up 1`，核对新表为空，写入一次已完成的执行和三条事件 | 版本 18，旧表保持一致，执行绑定任务 41 和成功导入 61 |
| 4 | 备份 18，恢复到新建的 `backup_restore` | 版本 18、`dirty=false`，核对旧表、会话、事件的定义与字段。回放恢复后的 3 条事件，文件仍指向 `demo/answer.go` 第 2 行 |
| 5 | 最后再次检查 `backup_source` | 仍只有原业务表和迁移记录，旧数据未变化 |

实测环境为 Windows amd64、Go 1.27.1 和 MySQL 8.0.45。单跑备份恢复通过，用时 9.43 秒。开启竞态检测时备份恢复 9.45 秒，原 [03.3 迁移测试](../../internal/database/trace_migration_test.go) 8.20 秒，均通过。该演练验证小型合成样本的逻辑恢复，不代表生产恢复耗时或持续写入期间的数据恢复能力。

## 手动备份与恢复命令

以下为同一流程的命令示例，适用于独立演练实例。先为源库准备只读客户端配置 `source.cnf`，为恢复实例准备 `restore.cnf`，将其保存在受限目录。两份配置的 `[client]` 部分明确指定主机、端口、用户、密码和 `default-character-set=utf8mb4`。检查实际实例和库名，暂停并发 DDL。使用新的备份文件名和未使用的目标库名，禁止把恢复命令指向原业务库。

```powershell
$src = (Resolve-Path -LiteralPath './source.cnf').Path
$dst = (Resolve-Path -LiteralPath './restore.cnf').Path
$backup = Join-Path $PWD 'v17-before.sql'
if (Test-Path -LiteralPath $backup) { throw '请使用新的备份文件名' }
mysqldump "--defaults-file=$src" --single-transaction --quick --hex-blob --no-tablespaces --set-gtid-purged=OFF --skip-add-drop-table "--result-file=$backup" backup_source
if ($LASTEXITCODE -ne 0) { throw '备份失败，停止升级' }
Get-FileHash -Algorithm SHA256 -LiteralPath $backup
mysql "--defaults-file=$dst" -e 'CREATE DATABASE backup_upgrade CHARACTER SET utf8mb4'
if ($LASTEXITCODE -ne 0) { throw '未能新建副本，停止恢复' }
$client = Start-Process -WindowStyle Hidden -FilePath mysql -ArgumentList @(
  ('"--defaults-file=' + $dst + '"'), '--binary-mode', '--database=backup_upgrade'
) -RedirectStandardInput $backup -PassThru -Wait
if ($client.ExitCode -ne 0) { throw '恢复失败，停止升级' }
mysql "--defaults-file=$dst" --database=backup_upgrade -e 'SELECT version, dirty FROM schema_migrations'
```

确认版本 17 且 `dirty=0` 后，将 `migrate` 指向刚验证的副本，执行单步 `up 1`。在复核业务数据、执行和事件后再备份版本 18。重复上述流程时将源配置与库名指向已升级的副本，改用新文件 `v18-with-trace.sql` 和新目标库 `backup_restore`，期望版本为 18。自动化测试覆盖两轮完整操作，推荐用它检查所有字段。

备份中包含账号资料、消息、源码和 Agent 上报。限制访问并按项目的备份保留策略存储，不放进 Git、日志或工单。文件哈希只校验备份字节，仍需在独立副本验证可恢复性。示例的单事务逻辑导出针对 InnoDB，本次没有演练跨实例复制和按时间点恢复。

## 出现故障时

1. 先停止新增的写入，保留 MCP 待发队列和原操作编号。仅实时推送异常时关闭 `TRACE_STREAM_ENABLED`，切换到轮询。
2. 需要整体退回时关闭 `TRACE_ENABLED` 或切回已验证的旧应用，保留版本 18 数据库。核对登录、任务、导入和原项目问答。新功能恢复后再按游标补读。
3. 若迁移显示 `dirty=1`，停止后续迁移，核查已执行的 DDL 和备份副本，避免强行覆盖版本号。需要恢复时先在新的空库恢复，核对备份时间点之后的新增业务数据与待发事件，再决定如何切换。
4. 仅在确有移除表的需求、已备份并确认可恢复且明确接受历史丢失时考虑数据库回退。日常应用回滚不执行 `down`。
