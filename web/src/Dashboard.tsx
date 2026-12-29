import { lazy, Suspense, useEffect, useState } from 'react'
import {
  Cable,
  ChevronRight,
  CircleHelp,
  FolderGit2,
  History,
  LayoutDashboard,
  ListChecks,
  LogOut,
  Network,
  Plus,
  RefreshCw,
  SquarePlay,
} from 'lucide-react'
import type { Api } from './api'
import { AgentGuide } from './AgentGuide'
import { CreateForm, LaunchDialog, type LaunchPreset } from './ProjectForms'
import { TaskList, RepositorySummary, SessionList } from './ProjectLists'
import { Loading } from './RoseLoader'
import {
  route,
  type Intent,
  type LocationInfo,
  type Project,
  type Section,
  type Task,
} from './workspace'

const Repositories = lazy(() => import('./Repositories').then((mod) => ({ default: mod.Repositories })))
const ReviewModal = lazy(() => import('./ReviewModal').then((mod) => ({ default: mod.ReviewModal })))

const areas = {
  overview: { icon: LayoutDashboard, title: '项目概览' },
  tasks: { icon: ListChecks, title: '任务管理' },
  repositories: { icon: FolderGit2, title: '仓库与导入' },
  sessions: { icon: History, title: '执行记录' },
}
type Dialog = Intent | 'help' | 'review' | undefined
interface Props {
  api: Api
  projects: Project[]
  active: Project
  section: Section
  task: LocationInfo['task']
  logout: () => void
  add: (entry: Project) => void
  intent?: Intent
  ready: () => void
}

export function Dashboard({ api, projects, active, section, task, logout, add, intent, ready }: Props) {
  const project = active.id
  const readOnly = active.status === 'archived'
  const [dialog, open] = useState<Dialog>(readOnly && intent !== 'project' ? undefined : intent)
  const [preset, setPreset] = useState<LaunchPreset>({})
  const [target, setTarget] = useState<Task>()
  const [refresh, setRefresh] = useState(0)
  const [created, setCreated] = useState<Task>()
  const [expanded, setExpanded] = useState(false)
  const [query, setQuery] = useState('')
  useEffect(() => {
    ready()
  }, [])
  useEffect(() => {
    setExpanded(false)
    setCreated(undefined)
    document.querySelector('.workspace-main')?.scrollTo(0, 0)
  }, [section, task])
  useEffect(() => {
    const onEscape = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setExpanded(false)
    }
    window.addEventListener('keydown', onEscape)
    return () => window.removeEventListener('keydown', onEscape)
  }, [])
  const close = () => open(undefined)
  function launch(input: LaunchPreset = {}) {
    setPreset(input)
    open('execution')
  }
  function bind() {
    location.hash = route(project, 'repositories')
    open('repository')
  }
  function reload() {
    setRefresh((x) => x + 1)
  }
  function createdTask(item: Task) {
    close()
    setCreated(item)
    reload()
  }
  const context = { api, project, path: '', sid: '' }
  const scope = { api, project, refresh, readOnly }
  const tasks = {
    ...scope,
    create: () => open('task'),
    review: (t: Task) => {
      setTarget(t)
      open('review')
    },
    start: (t: Task) => launch({ task: t }),
  }
  const guide = () => open('help')
  const entries = projects.filter((p) => p.name.toLowerCase().includes(query.trim().toLowerCase()))
  return (
    <div className={'workspace' + (expanded ? ' project-drawer-open' : '')}>
      <div className="workspace-bar row">
        <a className="brand row" href={route(project)}>
          <img width="25" src="/app/trace.svg" alt="" />
          <strong>Go-Server</strong>
        </a>
        <div className="workspace-crumb row">
          <button
            className="pick-mobile"
            aria-expanded={expanded}
            aria-label="切换项目"
            onClick={() => setExpanded(!expanded)}
          >
            <FolderGit2 />
            {active.name}
          </button>
          <span>项目工作区</span>
          <ChevronRight size={14} />
          <b>{areas[section].title}</b>
        </div>
        <div className="row push">
          <button
            className="new-mobile"
            aria-label="新建项目"
            title="新建项目"
            onClick={() => open('project')}
          >
            <Plus />
            新建项目
          </button>
          <button onClick={guide} className="guide-link">
            <Cable />
            连接 Agent
          </button>
          <a className="demo-link" href="#/demo">
            <SquarePlay size={16} />
            离线示例
          </a>
          <button onClick={logout} title="退出登录" aria-label="退出登录">
            <LogOut />
            <span>退出</span>
          </button>
        </div>
      </div>
      {expanded && (
        <button className="project-shade" aria-label="收起项目列表" onClick={() => setExpanded(false)} />
      )}
      <aside className="project-rail" aria-label="项目选择">
        <div className="rail-label row">
          我的项目<span>{projects.length}</span>
        </div>
        <button
          className="secondary new-project"
          onClick={() => {
            setExpanded(false)
            open('project')
          }}
        >
          <Plus />
          新建项目
        </button>
        {projects.length > 6 && (
          <input
            type="search"
            value={query}
            aria-label="搜索项目"
            placeholder="搜索项目"
            onChange={(e) => setQuery(e.target.value)}
          />
        )}
        <div className="project-picker">
          {entries.map((entry) => (
            <a
              key={entry.id}
              className="row"
              title={entry.name}
              href={route(entry.id)}
              aria-current={entry.id === project ? 'page' : undefined}
              onClick={() => setExpanded(false)}
            >
              <span className="project-letter">{Array.from(entry.name)[0]?.toUpperCase()}</span>
              <b>{entry.name}</b>
              {entry.status === 'archived' && <small>已归档</small>}
            </a>
          ))}
          {!entries.length && <p>没有匹配的项目</p>}
        </div>
      </aside>
      <nav className="workspace-nav" aria-label="当前项目">
        {(Object.keys(areas) as Section[]).map((key) => {
          const { icon: Icon, title } = areas[key]
          return (
            <a
              href={route(project, key === 'overview' ? '' : key)}
              key={key}
              aria-current={section === key ? 'page' : undefined}
            >
              <Icon size={16} />
              {title}
            </a>
          )
        })}
      </nav>
      <section className="workspace-main" aria-label="项目工作区">
        <div className="workspace-content">
          <div className="workspace-heading">
            <div>
              <div className="heading-context">
                <FolderGit2 size={14} />
                {section === 'overview' ? '项目 #' + project : active.name}
              </div>
              <h1>{section === 'overview' ? active.name : areas[section].title}</h1>
              {section === 'overview' && active.description && <p>{active.description}</p>}
              {readOnly && <p>项目已归档，仅供查阅。</p>}
            </div>
            <div className="row">
              {section !== 'repositories' && (
                <button className="icon-refresh" title="刷新当前页面" onClick={reload}>
                  <RefreshCw />
                </button>
              )}
              {!readOnly && (
                <button className="primary" onClick={() => launch()}>
                  <Network />
                  新建执行
                </button>
              )}
            </div>
          </div>
          {created && (
            <div className="created-task row" role="status">
              <span>已创建任务「{created.title}」</span>
              <button className="push" onClick={() => launch({ task: created })}>
                以此任务新建执行
              </button>
              <button onClick={() => setCreated(undefined)}>关闭</button>
            </div>
          )}
          {section === 'overview' && (
            <>
              <div className="workspace-pair">
                <TaskList {...tasks} compact />
                <RepositorySummary {...scope} bind={bind} start={(job) => launch({ job })} />
              </div>
              <SessionList {...scope} compact guide={guide} />
            </>
          )}
          {section === 'tasks' && <TaskList key={created?.id} {...tasks} />}
          {section === 'repositories' && (
            <Suspense fallback={<Loading>正在打开仓库…</Loading>}>
              <Repositories
                api={api}
                project={project}
                readOnly={readOnly}
                bindOpen={dialog === 'repository'}
                closeBind={close}
                openBind={bind}
                start={(job) => launch({ job })}
              />
            </Suspense>
          )}
          {section === 'sessions' && (
            <SessionList key={task || 'all'} {...scope} task={task} guide={guide} />
          )}
          <button className="workspace-help" onClick={guide}>
            <CircleHelp />
            如何让 Agent 上报事件？
          </button>
        </div>
      </section>
      {dialog === 'project' && (
        <CreateForm
          kind="project"
          api={api}
          close={close}
          saved={(entry) => {
            close()
            add(entry)
          }}
        />
      )}
      {dialog === 'task' && (
        <CreateForm kind="task" api={api} project={active} close={close} saved={createdTask} />
      )}
      {dialog === 'execution' && (
        <LaunchDialog api={api} project={active} initial={preset} close={close} />
      )}
      {dialog === 'help' && <AgentGuide context={context} close={close} />}
      {dialog === 'review' && target && (
        <Suspense fallback={<Loading>正在打开复盘…</Loading>}>
          <ReviewModal
            context={context}
            taskId={target.id}
            close={() => {
              close()
              reload()
            }}
          />
        </Suspense>
      )}
    </div>
  )
}
