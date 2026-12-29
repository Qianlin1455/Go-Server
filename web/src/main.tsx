import { createRoot } from 'react-dom/client'
import { useEffect, useState, type FormEvent } from 'react'
import {
  ArrowUpRight,
  ChevronRight,
  ChevronsUpDown,
  FolderGit2,
  FolderPlus,
  ListChecks,
  LogIn,
  LogOut,
  Network,
  Plus,
  RefreshCw,
  Upload,
} from 'lucide-react'
import '@xyflow/react/dist/style.css'
import './style.css'
import './workspace.css'
import { Dashboard } from './Dashboard'
import { CreateForm, LaunchDialog } from './ProjectForms'
import {
  route,
  parseRoute,
  type Intent,
  type LocationInfo,
  type Project,
  type Sessions,
} from './workspace'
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
const currentRoute = () => parseRoute(location.hash)
const entryActions = [
  { id: 'project', name: '新建项目', detail: '集中管理任务和执行记录', icon: FolderPlus },
  { id: 'task', name: '创建任务', detail: '记录目标，跟踪进度与证据', icon: ListChecks },
  { id: 'repository', name: '导入仓库', detail: '从 GitHub 保存固定版本的源码', icon: Upload },
  { id: 'execution', name: '新建执行', detail: '自定义根节点，连接 Agent 查看实时地图', icon: Network },
] as const
function Login({
  enter,
  expired,
  initial,
}: {
  enter: (api: Api, intent?: Intent) => void
  expired: boolean
  initial?: Intent
}) {
  const [intent, setIntent] = useState<Intent | undefined>(initial)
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
      if (created || intent) location.replace(route())
      enter(new Api(data.access_token, () => window.dispatchEvent(new Event('go-expired'))), intent)
    } catch (err) {
      if (!abort.signal.aborted)
        setError(created ? '账号已创建，请用刚注册的邮箱登录。' : errorText(err))
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="login entrance">
      <div className="entry-inner">
        <section className="entry-nav">
          <div className="brand row">
            <img width="31" src="/app/trace.svg" alt="" />
            <strong>Go-Server</strong>
          </div>
          <h1>项目工作区</h1>
          <div className="entry-actions">
            {entryActions.map(({ id, name, detail, icon: Icon }) => (
              <button
                key={id}
                type="button"
                aria-label={name}
                aria-pressed={intent === id}
                onClick={() => {
                  setIntent(id === intent ? undefined : id)
                  document.querySelector<HTMLInputElement>('.entrance input')?.focus()
                }}
              >
                <span className="entry-icon">
                  <Icon size={19} />
                </span>
                <span>
                  <strong>{name}</strong>
                  <small>{detail}</small>
                </span>
                <ChevronRight className="push" />
              </button>
            ))}
          </div>
        </section>
        <form className="dialog" onSubmit={submit}>
          <div className="row">
            <h2>{register ? '注册 Go-Server' : '登录 Go-Server'}</h2>
          </div>
          <p>
            {intent
              ? '登录后继续「' + entryActions.find((item) => item.id === intent)?.name + '」。'
              : register
                ? '注册账号后，先创建你的第一个项目。'
                : '使用账号登录，无需项目密码。刷新页面后需重新登录。'}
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
            <a href="#/demo">
              查看离线示例 <ArrowUpRight size={14} />
            </a>
          </div>
        </form>
      </div>
    </div>
  )
}

function Entry({ item, selected }: { item: Session; selected: boolean }) {
  return (
    <a
      className="execution"
      aria-current={selected}
      href={item === example ? '#/demo' : route(item.project_id, item.id)}
    >
      <b>{item.title}</b>
      <div className="row">
        <StatusLabel status={item.status} />
        <span>{item.last_seq} 条事件</span>
      </div>
    </a>
  )
}
function Demo({ signedIn }: { signedIn: boolean }) {
  return (
    <Workbench
      context={{ project: 'demo', sid: demoId, path: '' }}
      snapshot={offline}
      account={
        <>
          <a className="primary map-new" href="#/projects/new">
            <Plus size={16} />
            新建执行
          </a>
          <a className="secondary map-home" href={route()}>
            <LogIn size={16} />
            {signedIn ? '工作区' : '登录'}
          </a>
        </>
      }
      navigation={
        <>
          <div className="project-select">
            <FolderGit2 size={18} />
            <b>Go-Server</b>
            <small>离线示例</small>
          </div>
          <a className="map-workspace" href={route()}>
            <FolderGit2 size={16} />
            进入项目工作区
          </a>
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
  const [launch, setLaunch] = useState(false)
  const active = projects.find((p) => p.id === project)!
  const [refresh, setRefresh] = useState(0)
  const [snapshot, setSnapshot] = useState<Snapshot>()
  const [message, setMessage] = useState('')
  const base = sessionsPath(project)
  const path = base + '/' + sid
  const [moreAbort] = useState(() => new AbortController())
  useEffect(() => () => moreAbort.abort(), [moreAbort])
  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    let timer: ReturnType<typeof setTimeout>
    async function load() {
      try {
        const result = (await api.json<Sessions>(base, signal)).data
        setError('')
        setList((old) => {
          const appended = old.sessions
            .slice(result.sessions.length)
            .filter((item) => !result.sessions.some((s) => s.id === item.id))
          return appended.length
            ? { sessions: [...result.sessions, ...appended], next_cursor: old.next_cursor }
            : result
        })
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
  }, [api, base, refresh])
  useEffect(() => {
    const controller = new AbortController()
    void watchSession(api, path, controller.signal, (state, detail) => {
      setSnapshot(state ?? undefined)
      setMessage(detail || '')
    })
    return () => controller.abort()
  }, [api, path])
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
  return (
    <>
      <Workbench
        context={{ api, path, project, sid }}
        message={message || undefined}
        snapshot={snapshot}
        account={
          <>
            {active.status !== 'archived' && (
              <button className="primary map-new" onClick={() => setLaunch(true)}>
                <Plus />
                新建执行
              </button>
            )}
            <a className="secondary map-home" href={route(project)}>
              <FolderGit2 size={15} />
              工作区
            </a>
          </>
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
                {projects.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            </label>
            <div className="map-links">
              <a href={route(project, 'tasks')}>
                <ListChecks size={15} />
                任务管理
              </a>
              <a href={route(project, 'repositories')}>
                <FolderGit2 size={15} />
                仓库与导入
              </a>
            </div>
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
            <button className="map-logout" onClick={logout}>
              <LogOut />
              退出登录
            </button>
          </>
        }
      />
      {launch && <LaunchDialog api={api} project={active} initial={{}} close={() => setLaunch(false)} />}
    </>
  )
}

function Online({
  api,
  info,
  initial,
  logout,
}: {
  api: Api
  info: LocationInfo
  initial?: Intent
  logout: () => void
}) {
  const { project, sid, section, task } = info
  const [requested, setRequested] = useState<Intent | undefined>(info.intent || initial)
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
  function add(entry: Project) {
    if (!projects) return
    setProjects([entry, ...projects])
    if (requested === 'project') setRequested(undefined)
    location.replace(
      route(entry.id, requested === 'repository' ? 'repositories' : requested === 'task' ? 'tasks' : ''),
    )
  }
  useEffect(() => {
    if (!projects?.length) return
    if (!project || info.intent) {
      const target = project || projects[0].id
      location.replace(
        route(target, requested === 'repository' ? 'repositories' : requested === 'task' ? 'tasks' : ''),
      )
    }
  }, [projects, project, info.intent, requested])
  if (!projects || (projects.length && (!project || info.intent)))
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
      <CreateForm kind="project" first api={api} close={logout} unavailable={!!project} saved={add} />
    )
  const active = projects.find((p) => p.id === project)
  if (!active)
    return (
      <div className="empty-panel">
        <b role="alert">项目不存在或无访问权限。</b>
        <a href={route()} className="primary">
          返回我的项目
        </a>
        <button onClick={logout}>退出</button>
      </div>
    )
  if (sid) return <ProjectView key={project + '/' + sid} {...{ api, projects, project, sid, logout }} />
  return (
    <Dashboard
      key={project}
      {...{ api, projects, active, section, task, logout, add }}
      intent={requested}
      ready={() => setRequested(undefined)}
    />
  )
}

function App() {
  const [info, setInfo] = useState(currentRoute)
  const [account, setAccount] = useState<{ api: Api; initial?: Intent }>()
  const [expired, setExpired] = useState(false)
  useEffect(() => {
    const change = () => {
      const next = currentRoute()
      if (!next) setAccount((previous) => (previous ? { api: previous.api } : undefined))
      setInfo(next)
    }
    const expire = () => {
      setAccount(undefined)
      setExpired(true)
    }
    window.addEventListener('hashchange', change)
    window.addEventListener('go-expired', expire)
    return () => {
      window.removeEventListener('hashchange', change)
      window.removeEventListener('go-expired', expire)
    }
  }, [])
  if (!info) return <Demo signedIn={!!account} />
  if (!account)
    return (
      <Login
        enter={(api, initial) => {
          setAccount({ api, initial })
          setExpired(false)
          setInfo(currentRoute())
        }}
        expired={expired}
        initial={info.intent}
      />
    )
  return (
    <Online
      info={info}
      api={account.api}
      initial={account.initial}
      logout={() => {
        setAccount(undefined)
        setExpired(false)
        location.hash = '#/'
      }}
    />
  )
}
createRoot(document.getElementById('root')!).render(<App />)
