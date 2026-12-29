import { Api, ApiError, sessionsPath } from './api'
import type { TaskStatus } from './evidence'
import type { Session, Status } from './protocol'

export interface Project {
  id: string
  name: string
  description?: string | null
  status?: 'active' | 'archived'
}
export interface Task {
  id: string
  project_id: string
  title: string
  description?: string | null
  status: TaskStatus
  version: number
  updated_at: string
}
export interface Repository {
  id: string
  project_id: string
  owner: string
  repo: string
  default_branch: string
  last_sha?: string
  created_at?: string
  updated_at?: string
}
export interface ImportJob {
  id: string
  project_id: string
  repository_id: string
  owner: string
  repo: string
  status: 'queued' | 'running' | 'succeeded' | 'failed'
  attempts: number
  revision_sha: string
  created_at: string
  updated_at: string
}
export interface Page<T> {
  items: T[]
  total: number
  page: number
  page_size: number
}
export interface Sessions {
  sessions: Session[]
  next_cursor?: string
}
export const route = (project = '', view = '') => '#/projects/' + project + (view ? '/' + view : '')

export type Section = 'overview' | 'tasks' | 'repositories' | 'sessions'
export type Intent = 'project' | 'task' | 'repository' | 'execution'
export interface LocationInfo {
  project: string
  sid: string
  section: Section
  task?: string
  intent?: Intent
}
export function parseRoute(hash: string): LocationInfo | null {
  if (hash === '#/demo') return null
  const home: LocationInfo = { project: '', sid: '', section: 'overview' }
  if (hash === '#/projects/new') return { ...home, intent: 'execution' }
  const parts = hash.match(
    /^#\/projects\/([1-9]\d*)(?:\/(tasks|repositories|sessions|new|[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}))?$/,
  )
  if (!parts) {
    const filter = hash.match(/^#\/projects\/([1-9]\d*)\/sessions\?task_id=([1-9]\d*)$/)
    return filter ? { ...home, project: filter[1], section: 'sessions', task: filter[2] } : home
  }
  const [, project, action] = parts
  if (action === 'new') return { ...home, project, intent: 'execution' }
  if (action === 'tasks' || action === 'repositories' || action === 'sessions')
    return { ...home, project, section: action }
  return { ...home, project, sid: action || '' }
}

// v1 accepts numeric uint64s on write. Never round an ID to a different user's resource.
export function idNumber(id: string) {
  if (!/^[1-9]\d{0,19}$/.test(id) || BigInt(id) > 18446744073709551615n)
    throw new ApiError(400, 'INVALID_ID', '资源编号无效，请刷新后重试。')
  const value = Number(id)
  if (Number.isSafeInteger(value)) return value
  const raw = (JSON as JSON & { rawJSON?: (value: string) => unknown }).rawJSON
  if (raw) return raw(id)
  throw new ApiError(400, 'UNSAFE_ID', '浏览器无法准确写入这条资源的编号，请升级浏览器。')
}
export async function createImport(
  api: Api,
  project: string,
  repo: string,
  key: string,
  signal: AbortSignal,
) {
  return (
    await api.json<{ job_id: string; status: ImportJob['status']; revision_sha: string }>(
      '/projects/' + project + '/imports',
      signal,
      { repository_id: idNumber(repo) },
      'POST',
      key,
    )
  ).data
}

export interface StartOptions {
  title: string
  agent: string
  task?: string
  job?: string
}
export function prepareStart(project: string, options: StartOptions) {
  const title = options.title.trim(),
    agent = options.agent.trim()
  if (!title || [...title].length > 200 || !agent)
    throw new ApiError(400, 'INVALID_TITLE', '请填写 1–200 个字符的根节点标题和 Agent 名称。')
  const payload = {
    title,
    agent,
    ...(options.task ? { task_id: idNumber(options.task) } : {}),
    ...(options.job ? { import_job_id: idNumber(options.job) } : {}),
  }
  const sid = crypto.randomUUID()
  return {
    sid,
    path: sessionsPath(project) + '/' + sid,
    event: { v: 1, operation_id: crypto.randomUUID(), type: 'session.started', payload },
  }
}
export type StartRequest = ReturnType<typeof prepareStart>
export async function startExecution(api: Api, start: StartRequest, signal: AbortSignal) {
  const { data } = await api.json<{ seq: string; status: Status }>(
    start.path,
    signal,
    start.event,
    'PUT',
  )
  if (data.seq !== '1' || !data.status) throw new Error('Invalid start receipt')
  return start.sid
}
export function shortDate(value?: string) {
  if (!value) return ''
  const date = new Date(value)
  if (Number.isNaN(date.valueOf())) return ''
  return date.toLocaleString('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  })
}
