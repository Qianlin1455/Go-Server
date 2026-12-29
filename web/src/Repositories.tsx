import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import {
  BookMarked,
  ChevronLeft,
  ChevronRight,
  CircleAlert,
  CircleCheck,
  CircleX,
  CloudDownload,
  FolderGit2,
  GitBranch,
  GitCommitHorizontal,
  History,
  ListFilter,
  Play,
  RefreshCw,
  RotateCcw,
  X,
} from 'lucide-react'
import { ApiError, errorText, type Api } from './api'
import { Modal } from './Modal'
import { Loading } from './RoseLoader'
import { createImport, shortDate, type ImportJob, type Page, type Repository } from './workspace'
import './repositories.css'

interface Props {
  api: Api
  project: string
  readOnly: boolean
  bindOpen: boolean
  closeBind: () => void
  openBind: () => void
  start: (job: ImportJob) => void
}
type Target = Pick<Repository, 'id' | 'owner' | 'repo'>
type Status = ImportJob['status']
const stateNames = { queued: '排队中', running: '导入中', succeeded: '已成功', failed: '已失败' }
const nameOf = (repo: Target) => repo.owner + '/' + repo.repo

// Match the owner and repository allowlists in internal/githubclient. Never
// forward the input URL, a token, a query string or a subdirectory to the API.
export function parseRepository(input: string) {
  const match =
    /^(?:(?:https?:\/\/)?github\.com\/)?([a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?)\/([a-z0-9_.-]{1,104})\/?$/i.exec(
      input.trim(),
    )
  if (!match) return
  const repo = match[2].replace(/\.git$/i, '')
  if (!repo || repo.length > 100 || repo === '.' || repo === '..') return
  return { owner: match[1], repo }
}

export const pendingImport = (job: Pick<ImportJob, 'status'>) =>
  job.status === 'queued' || job.status === 'running'

const rejected = (error: unknown) =>
  error instanceof ApiError && error.status >= 400 && error.status < 500 && error.status !== 408

// One key per unresolved intent. The server may have committed the job even
// when the response was lost. An explicit new run after a receipt needs a new key.
export function importSender(api: Api, project: string, submit = createImport) {
  const keys = new Map<string, string>()
  return async (id: string, signal: AbortSignal) => {
    const key = keys.get(id) ?? crypto.randomUUID()
    keys.set(id, key)
    try {
      const receipt = await submit(api, project, id, key, signal)
      keys.delete(id)
      return receipt
    } catch (error) {
      if (rejected(error)) keys.delete(id)
      throw error
    }
  }
}

const errors: Record<string, string> = {
  INVALID_INPUT: '请检查仓库所有者和名称。',
  REPOSITORY_NOT_FOUND: '找不到公开仓库，请检查地址和可见性。',
  REPOSITORY_ALREADY_BOUND: '此仓库已绑定。请在仓库列表中选择“导入源码”。',
  GITHUB_RATE_LIMITED: 'GitHub 请求过于频繁，请稍后重试。',
  RATE_LIMITED: '绑定操作过于频繁，请稍后再试。',
  RATE_LIMIT_UNAVAILABLE: '暂时无法验证请求频率，请稍后再试。',
  GITHUB_TIMEOUT: '连接 GitHub 超时，请稍后重试。',
  GITHUB_UPSTREAM_ERROR: 'GitHub 暂时无法返回仓库信息，请稍后重试。',
  PROJECT_NOT_FOUND: '项目不存在或当前账号无权访问。',
  PROJECT_ARCHIVED: '项目已归档，无法继续导入。',
  IDEMPOTENCY_KEY_CONFLICT: '请求编号冲突，请刷新导入记录再试。',
}
function message(error: unknown) {
  return error instanceof ApiError ? errors[error.code] || errorText(error) : errorText(error)
}

type PageState<T> = { path: string; page?: Page<T>; error?: string }

// Schedule the next read only after this one settles. Changing pages or
// filters cancels both the queued timer and the current request.
export function watchPage<T>(
  api: Api,
  path: string,
  publish: (state: PageState<T>) => void,
  poll?: (row: T) => boolean,
) {
  const control = new AbortController()
  const { signal } = control
  let timer: ReturnType<typeof setTimeout> | undefined
  let last: Page<T> | undefined
  async function load() {
    try {
      const { data: page } = await api.json<Page<T>>(path, signal)
      if (signal.aborted) return
      last = page
      publish({ path, page })
      if (poll && page.items.some(poll)) timer = setTimeout(load, 2500)
    } catch (error) {
      if (signal.aborted) return
      const denied = rejected(error)
      publish({ path, page: denied ? undefined : last, error: message(error) })
      if (poll && !denied) timer = setTimeout(load, 6000)
    }
  }
  void load()
  return () => {
    clearTimeout(timer)
    control.abort()
  }
}

function usePage<T>(api: Api, path: string, revision: number, poll?: (row: T) => boolean) {
  const [data, setData] = useState<PageState<T>>()
  useEffect(() => watchPage<T>(api, path, setData, poll), [api, path, revision, poll])
  return data?.path === path ? data : undefined
}

function Pager({
  page,
  change,
  label,
}: {
  page?: Page<unknown>
  change: (page: number) => void
  label: string
}) {
  if (!page) return null
  const pages = Math.min(1000, Math.max(1, Math.ceil(page.total / page.page_size)))
  if (pages === 1 && page.page === 1) return null
  return (
    <div className="repo-pages row">
      <button
        aria-label={label + '上一页'}
        disabled={page.page <= 1}
        onClick={() => change(Math.min(pages, page.page - 1))}
      >
        <ChevronLeft />
      </button>
      <span>
        {page.page} / {pages}
      </span>
      <button
        aria-label={label + '下一页'}
        disabled={page.page >= pages}
        onClick={() => change(page.page + 1)}
      >
        <ChevronRight />
      </button>
    </div>
  )
}

function BindDialog({
  api,
  project,
  closeBind,
  bound,
  refresh,
}: Pick<Props, 'api' | 'project' | 'closeBind'> & {
  bound: (repo: Repository, automatic: boolean) => void
  refresh: () => void
}) {
  const [automatic, setAutomatic] = useState(true)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const request = useRef<AbortController | null>(null)
  useEffect(() => () => request.current?.abort(), [])
  async function bind(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (request.current) return
    const input = String(new FormData(event.currentTarget).get('repository') || '')
    const body = parseRepository(input)
    if (!body) {
      setError('请填写 GitHub 仓库主页地址或 owner/repo，不含分支、文件路径和访问令牌。')
      return
    }
    const control = new AbortController()
    request.current = control
    setBusy(true)
    setError('')
    try {
      const { data: repo } = await api.json<Repository>(
        '/projects/' + project + '/repositories',
        control.signal,
        body,
      )
      if (!control.signal.aborted) bound(repo, automatic)
    } catch (err) {
      if (control.signal.aborted) return
      setError(
        err instanceof ApiError ? message(err) : '没有收到绑定结果。请先关闭窗口，刷新仓库列表后再试。',
      )
      refresh()
    } finally {
      request.current = null
      if (!control.signal.aborted) setBusy(false)
    }
  }
  return (
    <Modal
      title="导入仓库"
      close={() => {
        if (!busy) closeBind()
      }}
    >
      <form className="repo-form" onSubmit={bind}>
        <label htmlFor="repo-address">GitHub 仓库地址</label>
        <input
          id="repo-address"
          name="repository"
          placeholder="https://github.com/owner/repo"
          autoFocus
          required
          disabled={busy}
          autoComplete="off"
          autoCapitalize="off"
          spellCheck={false}
          onChange={() => setError('')}
          aria-describedby="repo-hint"
        />
        <p id="repo-hint">
          仅支持公开仓库，也可以直接输入 <code>owner/repo</code>。
        </p>
        <label className="repo-check row">
          <input
            type="checkbox"
            checked={automatic}
            disabled={busy}
            onChange={(event) => setAutomatic(event.target.checked)}
          />
          绑定后立即导入源码
        </label>
        <p>绑定会记录默认分支的当前提交。导入成功后，可用这个版本开始执行。</p>
        {error && <p role="alert">{error}</p>}
        <div className="repo-actions row">
          <button type="button" className="secondary" disabled={busy} onClick={closeBind}>
            取消
          </button>
          <button className="primary" disabled={busy}>
            {busy ? <Loading>验证仓库…</Loading> : automatic ? '绑定并导入' : '仅绑定'}
          </button>
        </div>
      </form>
    </Modal>
  )
}
const causes: Record<string, string> = {
  GITHUB_NOT_FOUND: 'GitHub 上找不到该仓库或提交。',
  GITHUB_PRIVATE: '仓库已设为私有，无法读取源码。',
  GITHUB_FORBIDDEN: 'GitHub 拒绝读取该仓库。',
  GITHUB_TREE_BUDGET_EXCEEDED: '仓库目录超出导入上限。',
  GITHUB_RESPONSE_TOO_LARGE: 'GitHub 返回的数据过大。',
  TASK_TIMEOUT: '导入超时，请稍后重试。',
  MAX_ATTEMPTS_EXCEEDED: '自动重试已达到上限。',
}

function Failure({ api, job }: { api: Api; job: ImportJob }) {
  const [reason, setReason] = useState('')
  const [loading, setLoading] = useState(false)
  const request = useRef<AbortController | null>(null)
  useEffect(() => () => request.current?.abort(), [])
  async function read() {
    if (loading || reason) return
    const control = new AbortController()
    request.current = control
    setLoading(true)
    try {
      const { data } = await api.json<{ last_error_code?: string }>('/imports/' + job.id, control.signal)
      const code = data.last_error_code
      setReason((code && (causes[code] || errors[code])) || '导入未完成，请检查仓库和工作进程。')
    } catch (error) {
      if (!control.signal.aborted) setReason(message(error))
    } finally {
      if (!control.signal.aborted) setLoading(false)
    }
  }
  return (
    <details
      className="repo-failure"
      onToggle={(event) => {
        if (event.currentTarget.open) void read()
      }}
    >
      <summary>失败原因</summary>
      {loading ? <Loading>读取中…</Loading> : reason}
    </details>
  )
}

function State({ status }: { status: Status }) {
  if (status === 'queued' || status === 'running')
    return <Loading state={status === 'queued' ? 'waiting' : 'working'}>{stateNames[status]}</Loading>
  return (
    <span className={'repo-state ' + status}>
      {status === 'failed' ? <CircleX size={15} /> : <CircleCheck size={15} />}
      {stateNames[status]}
    </span>
  )
}

type Notice = { message: string; retry?: Target; error?: boolean }
function RepositoryList({ api, project, openBind, bindOpen, closeBind, start, readOnly }: Props) {
  const [revision, setRevision] = useState(0)
  const [repoPage, setRepoPage] = useState(1)
  const [jobPage, setJobPage] = useState(1)
  const [filter, setFilter] = useState<Target>()
  const [status, setStatus] = useState<Status | ''>('')
  const [notice, setNotice] = useState<Notice>()
  const [submitting, setSubmitting] = useState<string>()
  const request = useRef<AbortController | null>(null)
  const send = useMemo(() => importSender(api, project), [api, project])
  useEffect(() => () => request.current?.abort(), [])
  const prefix = '/projects/' + project
  const repositories = usePage<Repository>(
    api,
    prefix + '/repositories?page=' + repoPage + '&page_size=6',
    revision,
  )
  const query =
    '?page=' +
    jobPage +
    '&page_size=10' +
    (filter ? '&repository_id=' + filter.id : '') +
    (status ? '&status=' + status : '')
  const imports = usePage<ImportJob>(api, prefix + '/imports' + query, revision, pendingImport)
  const busy = new Set(imports?.page?.items.filter(pendingImport).map((job) => job.repository_id))
  function refresh() {
    setRevision((value) => value + 1)
  }
  function showJobs(repo?: Target) {
    setFilter(repo)
    setStatus('')
    setJobPage(1)
  }
  async function run(repo: Target, justBound = false) {
    if (request.current) return
    const control = new AbortController()
    request.current = control
    setSubmitting(repo.id)
    setNotice(undefined)
    try {
      const { job_id } = await send(repo.id, control.signal)
      if (control.signal.aborted) return
      showJobs()
      setNotice({ message: nameOf(repo) + ' 的导入记录为 #' + job_id + '。' })
    } catch (error) {
      if (control.signal.aborted) return
      const unknown = !rejected(error)
      const detail = unknown ? '未收到导入结果。重试会沿用原请求编号。' : message(error)
      setNotice({
        message: nameOf(repo) + (justBound ? ' 已绑定。' : ' · ') + detail,
        error: true,
        retry: unknown ? repo : undefined,
      })
    } finally {
      request.current = null
      if (!control.signal.aborted) {
        setSubmitting(undefined)
        refresh()
      }
    }
  }
  function bound(repo: Repository, automatic: boolean) {
    closeBind()
    setRepoPage(1)
    refresh()
    if (automatic) void run(repo, true)
    else setNotice({ message: '已绑定 ' + nameOf(repo) + '。可随时导入源码。' })
  }
  function loadError(text: string) {
    return (
      <div className="repo-muted row" role="alert">
        <CircleAlert size={16} />
        {text}
        <button className="secondary" onClick={refresh}>
          重新加载
        </button>
      </div>
    )
  }
  return (
    <div className="repo-workspace">
      <section className="repo-panel" aria-label="已绑定仓库">
        <div className="repo-heading row">
          <h2>已绑定仓库{repositories?.page && <span>{repositories.page.total}</span>}</h2>
          <button className="push" onClick={refresh} title="刷新仓库与导入记录">
            <RefreshCw />
          </button>
          <button className="primary" disabled={readOnly || !!submitting} onClick={openBind}>
            <CloudDownload />
            导入仓库
          </button>
        </div>
        {submitting && (
          <div className="repo-muted">
            <Loading>正在提交导入…</Loading>
          </div>
        )}
        {notice && (
          <div className="repo-notice row" role={notice.error ? 'alert' : 'status'}>
            {notice.error ? <CircleAlert size={16} /> : <CircleCheck size={16} />}
            <span>{notice.message}</span>
            {notice.retry && (
              <button className="secondary" onClick={() => void run(notice.retry!)}>
                重试提交
              </button>
            )}
            <button aria-label="关闭提示" className="push" onClick={() => setNotice(undefined)}>
              <X />
            </button>
          </div>
        )}
        {!repositories && (
          <div className="repo-muted">
            <Loading>读取仓库…</Loading>
          </div>
        )}
        {repositories?.error && loadError(repositories.error)}
        {repositories?.page?.total === 0 && (
          <div className="repo-empty">
            <FolderGit2 size={31} />
            <strong>还没有绑定仓库</strong>
            <p>导入公开的 GitHub 仓库后，就能在执行中定位源码和提问。</p>
          </div>
        )}
        {repositories?.page?.items.map((repo) => (
          <div key={repo.id} className="repo-item">
            <div className="repo-name row">
              <BookMarked size={18} />
              <strong>{nameOf(repo)}</strong>
            </div>
            <div className="repo-revision row">
              <GitBranch size={14} />
              <span title={repo.default_branch}>{repo.default_branch}</span>
              {repo.last_sha && (
                <code title={repo.last_sha}>
                  <GitCommitHorizontal size={15} />
                  {repo.last_sha.slice(0, 9)}
                </code>
              )}
            </div>
            <div className="repo-actions row">
              <button
                aria-pressed={filter?.id === repo.id}
                onClick={() => showJobs(filter?.id === repo.id ? undefined : repo)}
              >
                <History />
                查看记录
              </button>
              <button
                className="secondary"
                disabled={readOnly || !!submitting || busy.has(repo.id)}
                onClick={() => void run(repo)}
              >
                <CloudDownload />
                导入源码
              </button>
            </div>
          </div>
        ))}
        <Pager label="仓库" page={repositories?.page} change={setRepoPage} />
      </section>
      <section className="repo-panel" aria-label="导入记录">
        <div className="repo-heading row">
          <h2>导入记录{imports?.page && <span>{imports.page.total}</span>}</h2>
          {filter && (
            <button className="repo-filter" title="清除仓库筛选" onClick={() => showJobs()}>
              <ListFilter />
              <span>{nameOf(filter)}</span>
              <X />
            </button>
          )}
          <select
            className="push"
            aria-label="导入状态"
            value={status}
            onChange={(event) => {
              setStatus(event.target.value as Status | '')
              setJobPage(1)
            }}
          >
            <option value="">全部状态</option>
            {Object.entries(stateNames).map(([key, label]) => (
              <option key={key} value={key}>
                {label}
              </option>
            ))}
          </select>
        </div>
        {!imports && (
          <div className="repo-muted">
            <Loading>读取导入记录…</Loading>
          </div>
        )}
        {imports?.error && loadError(imports.error)}
        {imports?.page?.items.length === 0 && (
          <div className="repo-muted">
            {filter || status ? '没有符合筛选条件的记录。' : '暂无导入记录。'}
          </div>
        )}
        {imports?.page?.items.map((job) => (
          <div key={job.id} className="repo-job">
            <div className="repo-identity">
              <strong>{nameOf(job)}</strong>
              <code title={job.revision_sha}>
                #{job.id} <GitCommitHorizontal size={15} /> {job.revision_sha.slice(0, 9)}
              </code>
            </div>
            <div className="repo-progress">
              <State status={job.status} />
              {job.status === 'failed' && <Failure api={api} job={job} />}
            </div>
            <div className="repo-time">
              <time dateTime={job.created_at} title={job.created_at}>
                {shortDate(job.created_at)}
              </time>
              <span>
                {job.attempts
                  ? '已尝试 ' + job.attempts + ' 次'
                  : pendingImport(job)
                    ? '等待开始'
                    : '未记录次数'}
              </span>
            </div>
            <div className="repo-actions row">
              {!readOnly && job.status === 'succeeded' && (
                <button className="secondary" onClick={() => start(job)}>
                  <Play />
                  用此版本执行
                </button>
              )}
              {!readOnly && job.status === 'failed' && (
                <button
                  className="secondary"
                  disabled={!!submitting || busy.has(job.repository_id)}
                  onClick={() => void run({ id: job.repository_id, owner: job.owner, repo: job.repo })}
                >
                  <RotateCcw />
                  重新导入
                </button>
              )}
              {pendingImport(job) && <span>自动刷新中</span>}
            </div>
          </div>
        ))}
        <Pager label="导入记录" page={imports?.page} change={setJobPage} />
      </section>
      {bindOpen && <BindDialog {...{ api, project, closeBind, bound, refresh }} />}
    </div>
  )
}

export function Repositories(props: Props) {
  return <RepositoryList key={props.project} {...props} />
}
