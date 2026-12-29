import { createRoot } from 'react-dom/client'
import { useEffect, useState, type FormEvent } from 'react'
import { ChevronsUpDown, FolderGit2, LogIn, LogOut, RefreshCw } from 'lucide-react'
import '@xyflow/react/dist/style.css'
import './style.css'
import { Api, errorText, sessionsPath } from './api'
import { StatusLabel } from './display'
import { watchSession, type Snapshot } from './feed'
import { demoEvents, demoId, type Session } from './protocol'
import { project } from './projection'
import { Workbench } from './Workbench'
import { Loading } from './RoseLoader'

const offline: Snapshot = { graph: project(demoEvents), events: demoEvents, connection: '离线示例' }
const example: Session = {
  id: demoId,
  project_id: 'demo',
  title: offline.graph.nodes[0].label,
  agent: offline.graph.agent,
  status: offline.graph.status,
  last_seq: offline.graph.as_of_seq,
}
interface Project {
  id: string
  name: string
}
interface Sessions {
  sessions: Session[]
  next_cursor?: string
}
const route = (project = '', id = '') => '#/projects/' + project + (id ? '/' + id : '')
function currentRoute() {
  const parts = location.hash.match(/^#\/projects\/(\d+)?(?:\/([0-9a-f-]{36}))?$/)
  return parts ? { project: parts[1] || '', sid: parts[2] || '' } : null
}
function Login({ enter, expired }: { enter: (api: Api) => void; expired: boolean }) {
  const [error, setError] = useState(expired ? '登录已过期，请重新登录。' : '')
  const [register, setRegister] = useState(false)
  const [busy, setBusy] = useState(false)
  const [abort] = useState(() => new AbortController())
  useEffect(() => () => abort.abort(), [abort])
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    if (busy) return
    const fields = new FormData(e.currentTarget)
    const credentials = {
      email: String(fields.get('email')).trim(),
      password: String(fields.get('password')),
    }
    let created = false
    const api = new Api()
    setError('')
    setBusy(true)
    try {
      if (register) {
        const username = String(fields.get('username')).trim()
        const size = new TextEncoder().encode(credentials.password).length
        if ([...username].length < 3 || [...username].length > 50 || size < 8 || size > 72) {
          setError('用户名需 3–50 个字符，密码需 8–72 字节。')
          return
        }
        await api.json('/auth/register', abort.signal, { ...credentials, username })
        created = true
        setRegister(false)
      }
      const { data } = await api.json<{ access_token: string }>('/auth/login', abort.signal, credentials)
      if (!data.access_token) throw new Error()
      if (created) location.replace(route())
      enter(new Api(data.access_token, () => window.dispatchEvent(new Event('go-expired'))))
    } catch (err) {
      if (!abort.signal.aborted)
        setError(created ? '账号已创建，请用刚注册的邮箱登录。' : errorText(err))
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="login">
      <form className="dialog" onSubmit={submit}>
        <div className="row">
          <img width="30" src="/app/trace.svg" alt="" />
          <h2>{register ? '注册 Go-Server' : '登录 Go-Server'}</h2>
        </div>
        <p>
          {register
            ? '创建本服务的账号，然后建立自己的项目。'
            : '用 Go-Server 账号查看你的任务地图。刷新后需重新登录。'}
        </p>
        {register && (
          <label>
            用户名
            <input
              type="text"
              name="username"
              placeholder="3–50 个字符"
              autoComplete="nickname"
              required
            />
          </label>
        )}
        <label>
          邮箱
          <input type="email" name="email" autoComplete="username" required />
        </label>
        <label>
          密码
          <input
            type="password"
            name="password"
            autoComplete={register ? 'new-password' : 'current-password'}
            placeholder={register ? '8–72 字节' : undefined}
            required
          />
        </label>
        {error && <p role="alert">{error}</p>}
        <button className="primary" disabled={busy}>
          {busy ? <Loading>正在处理…</Loading> : register ? '注册并登录' : '登录'}
        </button>
        <div className="account-actions row">
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              setRegister(!register)
              setError('')
            }}
          >
            {register ? '已有账号，返回登录' : '注册账号'}
          </button>
          <a href="#/">查看离线示例</a>
        </div>
      </form>
    </div>
  )
}

function NewProject({
  api,
  open,
  logout,
  unavailable,
}: {
  api: Api
  open: (project: Project) => void
  logout: () => void
  unavailable: boolean
}) {
  const [name, setName] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [abort] = useState(() => new AbortController())
  useEffect(() => () => abort.abort(), [abort])
  async function create(e: FormEvent) {
    e.preventDefault()
    if (!name.trim() || busy) return
    setBusy(true)
    setError('')
    try {
      const result = await api.json<Project>('/projects', abort.signal, { name: name.trim() })
      open(result.data)
    } catch (err) {
      if (!abort.signal.aborted) setError(errorText(err))
      setBusy(false)
    }
  }
  return (
    <div className="login">
      <form className="dialog" onSubmit={create}>
        <div className="row">
          <FolderGit2 size={23} />
          <h2>创建第一个项目</h2>
        </div>
        {unavailable && <p role="alert">链接中的项目不存在或无访问权限。</p>}
        <p>项目用来保存 Agent 上报的执行记录。创建后可查看连接指引。</p>
        <label>
          项目名称
          <input value={name} required maxLength={128} onChange={(e) => setName(e.target.value)} />
        </label>
        {error && <p role="alert">{error}</p>}
        <button className="primary" disabled={busy || !name.trim()}>
          {busy ? <Loading>正在创建…</Loading> : '创建项目'}
        </button>
        <button type="button" onClick={logout} className="back">
          退出
        </button>
      </form>
    </div>
  )
}
function Entry({ item, selected }: { item: Session; selected: boolean }) {
  return (
    <a
      className="execution"
      aria-current={selected}
      href={item === example ? '#/' : route(item.project_id, item.id)}
    >
      <b>{item.title}</b>
      <div className="row">
        <StatusLabel status={item.status} />
        <span>{item.last_seq} 条事件</span>
      </div>
    </a>
  )
}
function Demo() {
  return (
    <Workbench
      context={{ project: 'demo', sid: demoId, path: '' }}
      snapshot={offline}
      account={
        <a className="primary" href={route()}>
          <LogIn size={16} />
          登录
        </a>
      }
      navigation={
        <>
          <div className="project-select">
            <FolderGit2 size={18} />
            <b>Go-Server</b>
            <small>示例项目</small>
          </div>
          <div className="section-heading row">
            <b>执行记录</b>
            <span>1</span>
          </div>
          <Entry item={example} selected />
        </>
      }
    />
  )
}
function ProjectView({
  api,
  projects,
  project,
  sid,
  logout,
}: {
  api: Api
  projects: Project[]
  project: string
  sid: string
  logout: () => void
}) {
  const [list, setList] = useState<Sessions>({ sessions: [] })
  const [error, setError] = useState('')
  const [ready, setReady] = useState(false)
  const [refresh, setRefresh] = useState(0)
  const [snapshot, setSnapshot] = useState<Snapshot>()
  const [message, setMessage] = useState('')
  const base = sessionsPath(project)
  const path = base + '/' + sid
  const allowed = projects.some((p) => p.id === project)
  const [moreAbort] = useState(() => new AbortController())
  useEffect(() => () => moreAbort.abort(), [moreAbort])
  useEffect(() => {
    if (!allowed) return
    const controller = new AbortController()
    const { signal } = controller
    let timer: ReturnType<typeof setTimeout>
    async function load() {
      try {
        const result = (await api.json<Sessions>(base, signal)).data
        setError('')
        setReady(true)
        setList((old) => {
          const appended = old.sessions
            .slice(result.sessions.length)
            .filter((item) => !result.sessions.some((s) => s.id === item.id))
          return appended.length
            ? { sessions: [...result.sessions, ...appended], next_cursor: old.next_cursor }
            : result
        })
        if (!sid && result.sessions.length) location.replace(route(project, result.sessions[0].id))
      } catch (err) {
        if (!signal.aborted) setError(errorText(err))
      }
      if (!signal.aborted) timer = setTimeout(load, 8000)
    }
    void load()
    return () => {
      controller.abort()
      clearTimeout(timer)
    }
  }, [api, allowed, base, project, sid, refresh])
  useEffect(() => {
    if (!sid || !allowed) return
    const controller = new AbortController()
    void watchSession(api, path, controller.signal, (state, detail) => {
      setSnapshot(state ?? undefined)
      setMessage(detail || '')
    })
    return () => controller.abort()
  }, [api, path, sid, allowed])
  async function more() {
    try {
      const result = (
        await api.json<Sessions>(
          base + '?cursor=' + encodeURIComponent(list.next_cursor!),
          moreAbort.signal,
        )
      ).data
      setList((old) => ({
        sessions: [
          ...old.sessions,
          ...result.sessions.filter((item) => !old.sessions.some((s) => s.id === item.id)),
        ],
        next_cursor: result.next_cursor,
      }))
    } catch (err) {
      setError(errorText(err))
    }
  }
  const info = !projects.length
    ? '尚无项目，请先在 Go-Server 中创建项目。'
    : !allowed
      ? '项目不存在或无访问权限，请重新选择。'
      : message || (!sid && (error || (ready ? '尚无执行记录，等待 Agent 开始任务。' : ''))) || undefined
  return (
    <Workbench
      context={{ api, path, project, sid }}
      message={info}
      snapshot={snapshot}
      account={
        <button className="secondary" onClick={logout}>
          <LogOut />
          退出
        </button>
      }
      navigation={
        <>
          <label className="project-select">
            <FolderGit2 size={18} />
            <b>{projects.find((p) => p.id === project)?.name || '选择项目'}</b>
            <ChevronsUpDown size={16} />
            <select
              aria-label="选择项目"
              value={project}
              onChange={(e) => {
                location.hash = route(e.target.value)
              }}
            >
              {!allowed && <option value="">请选择项目</option>}
              {projects.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </label>
          <div className="section-heading row">
            <b>执行记录</b>
            <button className="push" title="刷新执行记录" onClick={() => setRefresh(refresh + 1)}>
              <RefreshCw />
            </button>
          </div>
          {error && <p role="alert">{error}</p>}
          <div className="sessions">
            {list.sessions.map((item) => (
              <Entry
                key={item.id}
                item={
                  item.id === sid && snapshot
                    ? { ...item, status: snapshot.graph.status, last_seq: snapshot.graph.as_of_seq }
                    : item
                }
                selected={item.id === sid}
              />
            ))}
            {list.next_cursor && <button onClick={more}>更多执行</button>}
          </div>
        </>
      }
    />
  )
}
function Online({
  api,
  project,
  sid,
  logout,
}: {
  api: Api
  project: string
  sid: string
  logout: () => void
}) {
  const [projects, setProjects] = useState<Project[]>()
  const [error, setError] = useState('')
  const [retry, setRetry] = useState(0)
  useEffect(() => {
    const control = new AbortController()
    async function load() {
      const entries: Project[] = []
      for (let page = 1; ; page++) {
        const result = (
          await api.json<Project[]>('/projects?page_size=100&page=' + page, control.signal)
        ).data
        entries.push(...result)
        if (result.length < 100) break
      }
      setProjects(entries)
    }
    void load().catch((err) => {
      if (!control.signal.aborted) setError(errorText(err))
    })
    return () => control.abort()
  }, [api, retry])
  useEffect(() => {
    if (projects?.length && !project) location.replace(route(projects[0].id))
  }, [projects, project])
  if (!projects)
    return (
      <div className="empty-panel">
        {error ? <b>{error}</b> : <Loading>正在加载项目…</Loading>}
        {error && (
          <button
            onClick={() => {
              setError('')
              setRetry(retry + 1)
            }}
          >
            重试
          </button>
        )}
        <button onClick={logout}>退出</button>
      </div>
    )
  if (!projects.length)
    return (
      <NewProject
        api={api}
        logout={logout}
        unavailable={!!project}
        open={(entry) => {
          setProjects([entry])
          location.replace(route(entry.id))
        }}
      />
    )
  return <ProjectView key={project + '/' + sid} {...{ api, projects, project, sid, logout }} />
}
function App() {
  const [locationInfo, setLocationInfo] = useState(currentRoute)
  const [api, setApi] = useState<Api>()
  const [expired, setExpired] = useState(false)
  useEffect(() => {
    const change = () => {
      const next = currentRoute()
      if (!next) setApi(undefined)
      setLocationInfo(next)
    }
    const expire = () => {
      setApi(undefined)
      setExpired(true)
    }
    window.addEventListener('hashchange', change)
    window.addEventListener('go-expired', expire)
    return () => {
      window.removeEventListener('hashchange', change)
      window.removeEventListener('go-expired', expire)
    }
  }, [])
  if (!locationInfo) return <Demo />
  if (!api)
    return (
      <Login
        enter={(next) => {
          setApi(next)
          setExpired(false)
        }}
        expired={expired}
      />
    )
  return (
    <Online
      api={api}
      {...locationInfo}
      logout={() => {
        setApi(undefined)
        location.hash = '#/'
      }}
    />
  )
}
createRoot(document.getElementById('root')!).render(<App />)
