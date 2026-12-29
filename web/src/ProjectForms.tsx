import { useEffect, useRef, useState, type FormEvent } from 'react'
import { FolderPlus, Network, Play, RefreshCw } from 'lucide-react'
import { Api, ApiError, errorText } from './api'
import { Modal } from './Modal'
import { Loading } from './RoseLoader'
import { taskStates } from './evidence'
import {
  prepareStart,
  route,
  startExecution,
  type ImportJob,
  type Page,
  type Project,
  type StartRequest,
  type Task,
} from './workspace'

function useSignal() {
  const [controller] = useState(() => new AbortController())
  useEffect(() => () => controller.abort(), [controller])
  return controller.signal
}
type FormInfo = { api: Api; close: () => void } & (
  | { kind: 'project'; saved: (entry: Project) => void; first?: boolean; unavailable?: boolean }
  | { kind: 'task'; project: Project; saved: (entry: Task) => void }
)
export function CreateForm(props: FormInfo) {
  const { api, close } = props
  const [name, setName] = useState('')
  const [description, setDescription] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const signal = useSignal()
  const isProject = props.kind === 'project'
  const first = isProject && props.first
  const title = isProject ? '新建项目' : '创建任务'
  const limit = isProject ? 128 : 200
  const valid = name.trim() && [...name.trim()].length <= limit

  async function submit(e: FormEvent) {
    e.preventDefault()
    if (!valid || busy) return
    setError('')
    setBusy(true)
    const info = description.trim() ? { description: description.trim() } : {}
    try {
      if (props.kind === 'project') {
        const result = await api.json<Project>('/projects', signal, { name: name.trim(), ...info })
        props.saved(result.data)
      } else {
        const result = await api.json<Task>('/projects/' + props.project.id + '/tasks', signal, {
          title: name.trim(),
          ...info,
        })
        props.saved(result.data)
      }
    } catch (err) {
      if (signal.aborted) return
      setError(
        err instanceof ApiError && err.code === 'PROJECT_ALREADY_EXISTS'
          ? '已有同名项目，请换个名称。'
          : err instanceof ApiError && err.status < 500
            ? errorText(err)
            : '没有收到创建结果，请先刷新列表核对是否已创建。',
      )
      setBusy(false)
    }
  }
  const form = (
    <form className="project-form" onSubmit={submit}>
      {first && (
        <>
          <div className="row">
            <FolderPlus size={24} />
            <h2>创建第一个项目</h2>
          </div>
          {props.unavailable && <p role="alert">链接中的项目不存在或无访问权限。</p>}
        </>
      )}
      <p>
        {props.kind === 'project'
          ? '在项目里管理任务、导入仓库，并用你填写的标题创建任务地图。'
          : '所属项目 · ' + props.project.name}
      </p>
      <label>
        {isProject ? '项目名称' : '任务标题'}
        <input
          required
          autoFocus
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder={isProject ? '例如，订单服务' : '例如，排查订单重复扣款'}
        />
      </label>
      {[...name.trim()].length > limit && <span role="alert">最多 {limit} 个字符。</span>}
      <label>
        {isProject ? '项目描述' : '任务描述'}（可选）
        <textarea
          value={description}
          maxLength={4000}
          rows={3}
          placeholder={isProject ? '记录项目用途' : '写下目标和验收标准'}
          onChange={(e) => setDescription(e.target.value)}
        />
      </label>
      {error && <p role="alert">{error}</p>}
      <div className="row form-actions">
        <button type="button" disabled={busy} onClick={close}>
          {first ? '退出' : '取消'}
        </button>
        <button className="primary" disabled={busy || !valid}>
          {busy ? <Loading>正在创建…</Loading> : isProject ? '创建项目' : '创建任务'}
        </button>
      </div>
    </form>
  )
  return first ? (
    <div className="login first-project">
      <section className="dialog">{form}</section>
    </div>
  ) : (
    <Modal
      title={title}
      close={() => {
        if (!busy) close()
      }}
    >
      {form}
    </Modal>
  )
}

function useOptions<T extends { id: string }>(api: Api, path: string, seed?: T) {
  const [page, setPage] = useState(1)
  const [items, setItems] = useState<T[]>(seed ? [seed] : [])
  const [error, setError] = useState('')
  const [more, setMore] = useState(false)
  const [retry, setRetry] = useState(0)
  const [loading, setLoading] = useState(true)
  useEffect(() => {
    const ctrl = new AbortController()
    setLoading(true)
    setError('')
    api
      .json<Page<T>>(path + (path.includes('?') ? '&' : '?') + 'page_size=50&page=' + page, ctrl.signal)
      .then(({ data }) => {
        if (ctrl.signal.aborted) return
        setItems((old) => {
          const entries = new Map(old.map((item) => [item.id, item]))
          data.items.forEach((item) => entries.set(item.id, item))
          return [...entries.values()]
        })
        setMore(page * 50 < data.total)
        setLoading(false)
      })
      .catch((err) => {
        if (!ctrl.signal.aborted) {
          setLoading(false)
          setError(errorText(err))
        }
      })
    return () => ctrl.abort()
  }, [api, path, page, retry])
  return {
    items,
    loading,
    extra: (name: string) =>
      loading ? (
        <small>正在查找{name}…</small>
      ) : error ? (
        <div className="row">
          <small role="alert">
            {name}加载失败，{error}
          </small>
          <button type="button" onClick={() => setRetry(retry + 1)}>
            重试
          </button>
        </div>
      ) : more ? (
        <button type="button" className="more-choices" onClick={() => setPage(page + 1)}>
          加载更多{name}
        </button>
      ) : null,
  }
}

export interface LaunchPreset {
  task?: Task
  job?: ImportJob
}
export function LaunchDialog({
  api,
  project,
  initial,
  close,
}: {
  api: Api
  project: Project
  initial: LaunchPreset
  close: () => void
}) {
  const [task, setTask] = useState(initial.task?.id || '')
  const [job, setJob] = useState(initial.job?.id || '')
  const [title, setTitle] = useState(initial.task?.title || '')
  const editedTitle = useRef(false)
  const [agent, setAgent] = useState('Codex')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [retry, setRetry] = useState<StartRequest>()
  const pending = useRef(false)
  const signal = useSignal()
  const base = '/projects/' + project.id
  const tasks = useOptions<Task>(api, base + '/tasks', initial.task)
  const jobs = useOptions<ImportJob>(api, base + '/imports?status=succeeded', initial.job)
  const choices = jobs.items.filter(
    (item) => item.status === 'succeeded' && item.project_id === project.id,
  )
  const length = [...title.trim()].length
  const valid =
    length > 0 && length <= 200 && !!agent.trim() && (!job || choices.some((item) => item.id === job))
  function choose(id: string) {
    if (!editedTitle.current || !title.trim())
      setTitle(tasks.items.find((item) => item.id === id)?.title || '')
    setTask(id)
  }
  async function submit(e: FormEvent) {
    e.preventDefault()
    if (!valid || pending.current) return
    pending.current = true
    setBusy(true)
    setError('')
    let request = retry
    try {
      request ??= prepareStart(project.id, { title, agent, task, job })
      const sid = await startExecution(api, request, signal)
      if (!signal.aborted) location.hash = route(project.id, sid)
    } catch (err) {
      if (signal.aborted) return
      if (request && (!(err instanceof ApiError) || err.status >= 500 || err.status === 408)) {
        setRetry(request)
        setError('暂时无法确认是否创建成功。重试将沿用原执行编号，避免重复创建。')
      } else {
        setRetry(undefined)
        setError(
          err instanceof ApiError && err.code === 'INVALID_REFERENCE'
            ? '任务或源码版本已不可用，请重新选择。'
            : errorText(err),
        )
      }
      pending.current = false
      setBusy(false)
    }
  }
  return (
    <Modal
      title="新建执行"
      close={() => {
        if (!busy) close()
      }}
    >
      <form onSubmit={submit} className="project-form">
        <p>所属项目 · {project.name}</p>
        <fieldset disabled={busy || !!retry}>
          <label>
            关联任务（可选）
            <select value={task} onChange={(e) => choose(e.target.value)}>
              <option value="">不关联任务</option>
              {tasks.items
                .filter((t) => t.project_id === project.id)
                .map((t) => (
                  <option key={t.id} value={t.id}>
                    #{t.id} · {t.title} · {taskStates[t.status]}
                  </option>
                ))}
            </select>
          </label>
          {tasks.extra('任务')}
          <label>
            根节点标题
            <textarea
              autoFocus
              value={title}
              required
              rows={2}
              placeholder="这次希望 Agent 完成什么？"
              onChange={(e) => {
                setTitle(e.target.value)
                editedTitle.current = !!e.target.value.trim()
              }}
            />
          </label>
          <div className="row root-preview">
            <Network size={15} />
            <span>{title.trim() || '此处预览地图根节点'}</span>
            <small className="push" role={length > 200 ? 'alert' : undefined}>
              {length} / 200
            </small>
          </div>
          <label>
            源码版本（可选）
            <select value={job} onChange={(e) => setJob(e.target.value)}>
              <option value="">不绑定源码快照</option>
              {choices.map((j) => (
                <option key={j.id} value={j.id}>
                  #{j.id} · {j.owner}/{j.repo} · {j.revision_sha.slice(0, 10)}
                </option>
              ))}
            </select>
          </label>
          {jobs.extra('源码版本')}
          <small>
            {job
              ? '版本将在创建执行时固定。'
              : !jobs.loading && !choices.length
                ? '先在「仓库与导入」中完成导入，即可选择源码版本。'
                : '仅绑定成功导入的版本后，才可对文件节点提问。'}
          </small>
          <label>
            Agent 名称
            <input
              required
              value={agent}
              maxLength={80}
              onChange={(e) => setAgent(e.target.value)}
              placeholder="Codex 或 Claude Code"
            />
          </label>
        </fieldset>
        <p>先创建根节点，再复制接入指引给 Agent 继续上报。执行记录和任务状态分别保存。</p>
        {error && <p role="alert">{error}</p>}
        {retry && <a href={route(project.id, retry.sid)}>查看原执行</a>}
        <div className="row form-actions">
          <button type="button" onClick={close} disabled={busy}>
            取消
          </button>
          <button className="primary" disabled={!valid || busy}>
            {busy ? (
              <Loading>正在创建…</Loading>
            ) : retry ? (
              <>
                <RefreshCw />
                重试创建
              </>
            ) : (
              <>
                <Play />
                开始执行
              </>
            )}
          </button>
        </div>
      </form>
    </Modal>
  )
}
