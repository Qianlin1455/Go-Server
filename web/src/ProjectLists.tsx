import { useEffect, useRef, useState, type ReactNode } from 'react'
import {
  ArrowRight,
  ArrowUpRight,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Circle,
  CircleDot,
  FolderGit2,
  GitCommitHorizontal,
  History,
  ListChecks,
  Network,
  Play,
  Plus,
  RefreshCw,
  Upload,
} from 'lucide-react'
import { Api, ApiError, errorText, sessionsPath } from './api'
import { StatusLabel } from './display'
import { taskStates, type TaskStatus } from './evidence'
import { Loading } from './RoseLoader'
import {
  route,
  shortDate,
  type ImportJob,
  type Page,
  type Repository,
  type Sessions,
  type Task,
} from './workspace'

type Scope = { api: Api; project: string; refresh: number; readOnly: boolean }
type TaskProps = Scope & {
  create: () => void
  start: (task: Task) => void
  review: (task: Task) => void
}

function useQuery<T>(api: Api, path: string, refresh: number) {
  const [result, setResult] = useState<{ path: string; data?: T; error?: string }>()
  const [retry, setRetry] = useState(0)
  useEffect(() => {
    const ctrl = new AbortController()
    api
      .json<T>(path, ctrl.signal)
      .then(({ data }) => {
        if (!ctrl.signal.aborted) setResult({ path, data })
      })
      .catch((err) => {
        if (!ctrl.signal.aborted) setResult({ path, error: errorText(err) })
      })
    return () => ctrl.abort()
  }, [api, path, refresh, retry])
  const current = result?.path === path ? result : undefined
  return {
    data: current?.data,
    reload: () => setRetry((x) => x + 1),
    state: current?.error ? (
      <div className="project-placeholder" role="alert">
        {current.error}
        <button onClick={() => setRetry((x) => x + 1)}>
          <RefreshCw />
          重试
        </button>
      </div>
    ) : !current ? (
      <div className="project-placeholder">
        <Loading>正在加载…</Loading>
      </div>
    ) : null,
  }
}
function Heading({ children, action }: { children: ReactNode; action?: ReactNode }) {
  return (
    <div className="block-heading row">
      <h2>{children}</h2>
      <div className="push row">{action}</div>
    </div>
  )
}

const taskIcons = { todo: Circle, doing: CircleDot, done: CheckCircle2 }
function TaskLabel({ task }: { task: Task }) {
  const Icon = taskIcons[task.status]
  return (
    <span className={'task-state ' + task.status}>
      <Icon size={14} />
      {taskStates[task.status]}
    </span>
  )
}
export function TaskList({
  api,
  project,
  refresh,
  create,
  start,
  review,
  readOnly,
  compact = false,
}: TaskProps & { compact?: boolean }) {
  const [status, setStatus] = useState<TaskStatus | ''>('')
  const [page, setPage] = useState(1)
  const [pending, setPending] = useState('')
  const [error, setError] = useState('')
  const [abort] = useState(() => new AbortController())
  useEffect(() => () => abort.abort(), [abort])
  const size = compact ? 3 : 10
  const path =
    '/projects/' +
    project +
    '/tasks?page=' +
    page +
    '&page_size=' +
    size +
    (status ? '&status=' + status : '')
  const { data, state, reload } = useQuery<Page<Task>>(api, path, refresh)
  async function transition(task: Task) {
    if (pending || readOnly || task.status === 'done') return
    setPending(task.id)
    setError('')
    try {
      await api.json(
        '/tasks/' + task.id + '/status',
        abort.signal,
        { status: task.status === 'todo' ? 'doing' : 'todo', version: task.version },
        'PATCH',
      )
    } catch (err) {
      if (abort.signal.aborted) return
      setError(
        err instanceof ApiError && err.code === 'VERSION_CONFLICT'
          ? '任务已在别处修改，已刷新列表，请重新核对。'
          : errorText(err),
      )
    } finally {
      if (!abort.signal.aborted) {
        setPending('')
        reload()
      }
    }
  }
  const next = data && page * size < data.total
  return (
    <section className={'project-block task-block' + (compact ? ' compact' : '')} aria-label="项目任务">
      <Heading
        action={
          !readOnly && (
            <button className={compact ? 'block-action' : 'primary'} onClick={create}>
              <Plus />
              创建任务
            </button>
          )
        }
      >
        <ListChecks />
        任务{data && <span>{data.total}</span>}
      </Heading>
      {!compact && (
        <div className="list-filters row" aria-label="按任务状态筛选">
          {(['', 'todo', 'doing', 'done'] as const).map((s) => (
            <button
              key={s}
              aria-pressed={status === s}
              onClick={() => {
                setPage(1)
                setStatus(s)
                setError('')
              }}
            >
              {s ? taskStates[s] : '全部'}
            </button>
          ))}
        </div>
      )}
      {error && (
        <p className="list-error" role="alert">
          {error}
        </p>
      )}
      {state}
      {data &&
        (!data.items.length ? (
          <div className="project-placeholder">
            {status || page > 1
              ? '当前筛选下没有任务。'
              : '还没有任务。创建任务后，可以为它发起一次或多次执行。'}
          </div>
        ) : (
          data.items.map((task) => (
            <div className="task-item" key={task.id}>
              <div className="task-info">
                <div className="row">
                  <TaskLabel task={task} />
                  <strong title={task.title}>{task.title}</strong>
                </div>
                {!compact && (
                  <>
                    {task.description && <p>{task.description}</p>}
                    <div className="item-meta row">
                      <code>#{task.id}</code>
                      <span>{shortDate(task.updated_at)}</span>
                      <a href={route(project, 'sessions?task_id=' + task.id)}>关联执行</a>
                      <button onClick={() => review(task)}>证据与复盘</button>
                    </div>
                  </>
                )}
              </div>
              {!readOnly && (
                <div className="task-buttons row">
                  {!compact && task.status !== 'done' && (
                    <button disabled={!!pending} onClick={() => void transition(task)}>
                      {pending === task.id
                        ? '正在更新…'
                        : task.status === 'todo'
                          ? '标为进行中'
                          : '移回待处理'}
                    </button>
                  )}
                  <button
                    className={compact ? 'mini-start' : 'secondary'}
                    aria-label={'为「' + task.title + '」新建执行'}
                    title="以任务标题新建执行"
                    onClick={() => start(task)}
                  >
                    <Play />
                    {compact ? '执行' : '新建执行'}
                  </button>
                </div>
              )}
            </div>
          ))
        ))}
      {compact ? (
        <a className="block-link" href={route(project, 'tasks')}>
          查看全部任务
          <ArrowRight size={14} />
        </a>
      ) : (
        data &&
        (page > 1 || next) && (
          <div className="list-pages row">
            <button disabled={page === 1} onClick={() => setPage(page - 1)}>
              <ChevronLeft />
              上一页
            </button>
            第 {page} 页
            <button disabled={!next} onClick={() => setPage(page + 1)}>
              下一页
              <ChevronRight />
            </button>
          </div>
        )
      )}
    </section>
  )
}

export function RepositorySummary({
  api,
  project,
  refresh,
  readOnly,
  bind,
  start,
}: Scope & { bind: () => void; start: (job: ImportJob) => void }) {
  const base = '/projects/' + project
  const repos = useQuery<Page<Repository>>(api, base + '/repositories?page_size=3', refresh)
  const jobs = useQuery<Page<ImportJob>>(api, base + '/imports?status=succeeded&page_size=1', refresh)
  const job = jobs.data?.items[0]
  return (
    <section className="project-block repository-summary" aria-label="项目仓库">
      <Heading
        action={
          !readOnly && (
            <button className="block-action" onClick={bind}>
              <Upload />
              导入仓库
            </button>
          )
        }
      >
        <FolderGit2 />
        仓库{repos.data && <span>{repos.data.total}</span>}
      </Heading>
      {repos.state}
      {repos.data &&
        (!repos.data.items.length ? (
          <div className="project-placeholder">导入公开 GitHub 仓库后，可选择固定的源码版本。</div>
        ) : (
          <div className="bound-repos">
            {repos.data.items.map((repo) => (
              <a key={repo.id} className="row" href={route(project, 'repositories')}>
                <FolderGit2 size={15} />
                <strong>
                  {repo.owner}/{repo.repo}
                </strong>
                <code className="push">{repo.default_branch}</code>
              </a>
            ))}
            {jobs.state}
            {job ? (
              <div className="recent-job">
                <div className="row">
                  <GitCommitHorizontal size={15} />
                  <span>最近导入</span>
                  <code title={job.revision_sha}>{job.revision_sha.slice(0, 8)}</code>
                  {!readOnly && (
                    <button className="push" onClick={() => start(job)}>
                      用此版本执行
                    </button>
                  )}
                </div>
                <small>
                  {job.owner}/{job.repo} · {shortDate(job.updated_at)}
                </small>
              </div>
            ) : (
              jobs.data && <p>暂无成功导入的版本，可在导入记录中查看进度。</p>
            )}
          </div>
        ))}
      <a className="block-link" href={route(project, 'repositories')}>
        查看仓库与导入记录
        <ArrowRight size={14} />
      </a>
    </section>
  )
}

export function SessionList({
  api,
  project,
  refresh,
  task,
  compact = false,
  guide,
}: Scope & { task?: string; compact?: boolean; guide: () => void }) {
  const base = sessionsPath(project) + '?limit=' + (compact ? 5 : 20) + (task ? '&task_id=' + task : '')
  const { data, state } = useQuery<Sessions>(api, base, refresh)
  const [pages, setPages] = useState<Sessions[]>([])
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const control = useRef<AbortController>(undefined)
  useEffect(() => {
    setPages([])
    setError('')
    setBusy(false)
    return () => control.current?.abort()
  }, [base, refresh])
  const cursor = pages.length ? pages.at(-1)?.next_cursor : data?.next_cursor
  async function more() {
    if (!cursor || busy) return
    const ctrl = (control.current = new AbortController())
    setBusy(true)
    setError('')
    try {
      const result = await api.json<Sessions>(
        base + '&cursor=' + encodeURIComponent(cursor),
        ctrl.signal,
      )
      if (!ctrl.signal.aborted) setPages((old) => [...old, result.data])
    } catch (err) {
      if (!ctrl.signal.aborted) setError(errorText(err))
    } finally {
      if (!ctrl.signal.aborted) setBusy(false)
    }
  }
  const seen = new Set<string>()
  const items = [...(data?.sessions || []), ...pages.flatMap((p) => p.sessions)].filter((item) => {
    if (seen.has(item.id)) return false
    seen.add(item.id)
    return true
  })
  return (
    <section className="project-block session-block" aria-label="执行记录">
      <Heading
        action={
          compact ? (
            <a href={route(project, 'sessions')}>
              全部记录 <ArrowRight size={14} />
            </a>
          ) : task ? (
            <a href={route(project, 'sessions')}>清除筛选</a>
          ) : undefined
        }
      >
        <History />
        {compact ? '最近执行' : task ? '任务 #' + task + ' 的执行' : '全部执行'}
      </Heading>
      {state}
      {data && !items.length && (
        <div className="project-placeholder">
          {task ? '此任务尚无关联执行。' : '尚无执行记录。新建执行后，地图会从你填写的根节点开始。'}
          <button className="secondary" onClick={guide}>
            查看 Agent 接入步骤
          </button>
        </div>
      )}
      {items.map((s) => (
        <a key={s.id} className="session-row" href={route(project, s.id)}>
          <span className="session-symbol">
            <Network size={17} />
          </span>
          <div className="session-main">
            <strong>{s.title}</strong>
            <div className="row item-meta">
              <span>{s.agent}</span>
              {s.task_id && <span>任务 #{s.task_id}</span>}
              {s.revision_sha && <code>{s.revision_sha.slice(0, 8)}</code>}
              <span>{s.last_seq} 条事件</span>
            </div>
          </div>
          <StatusLabel status={s.status} />
          <time dateTime={s.updated_at}>{shortDate(s.updated_at)}</time>
          <ArrowUpRight size={16} />
        </a>
      ))}
      {error && (
        <p className="list-error" role="alert">
          {error}
        </p>
      )}
      {!compact && cursor && (
        <div className="list-pages">
          <button disabled={busy} onClick={() => void more()}>
            {busy ? <Loading>正在加载…</Loading> : '加载更多执行'}
          </button>
        </div>
      )}
    </section>
  )
}
