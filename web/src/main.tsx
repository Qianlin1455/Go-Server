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
  const [busy, setBusy] = useState(false)
  const [abort] = useState(() => new AbortController())
  useEffect(() => () => abort.abort(), [abort])
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    if (busy) return
    const credentials = Object.fromEntries(new FormData(e.currentTarget))
    setBusy(true)
    try {
      const { data } = await new Api().json<{ access_token: string }>(
        '/auth/login',
        abort.signal,
        credentials,
      )
      if (!data.access_token) throw new Error()
      enter(new Api(data.access_token, () => window.dispatchEvent(new Event('go-expired'))))
    } catch (err) {
      setBusy(false)
      setError(errorText(err))
    }
  }
  return (
    <div className="login">
      <form className="dialog" onSubmit={submit}>
        <div className="row">
          <img width="34" src="/app/trace.svg" alt="" />
          <h2>登录 Go-Server</h2>
        </div>
        <p>使用已有账号查看项目。刷新页面后需要重新登录。</p>
        <label>
          邮箱
          <input type="email" name="email" autoComplete="username" required />
        </label>
        <label>
          密码
          <input type="password" name="password" autoComplete="current-password" required />
        </label>
        {error && <p role="alert">{error}</p>}
        <button className="primary" disabled={busy}>
          {busy ? '正在登录…' : '登录'}
        </button>
        <a href="#/">查看离线示例</a>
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
        <b>{error || '正在加载项目…'}</b>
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
