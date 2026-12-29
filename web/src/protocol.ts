import fixture from '../../docs/Go-Server-v2.0-trace-demo.json' with { type: 'json' }

export type Outcome = 'completed' | 'failed' | 'cancelled'
export type Status = 'running' | Outcome
export type Progress = 'running' | 'blocked' | 'done'
export type CheckResult = 'passed' | 'failed' | 'not_run'

interface FileFields {
  path: string
  action: 'read' | 'create' | 'modify' | 'delete'
  line_start?: number
  line_end?: number
}

type NewNode = { id: string; parent_id: string; label: string } & (
  { kind: 'feature' | 'api' | 'symbol' } | ({ kind: 'file' } & FileFields)
)
type Link = { from: string; to: string; kind: 'calls' | 'imports'; location_id?: string }
type Report = { node_id: string; name: string; result: CheckResult; summary: string }

interface Payloads {
  'session.started': { title: string; agent: string; task_id?: string; import_job_id?: string }
  'node.added': NewNode
  'edge.added': Link
  'check.reported': Report
  'node.status_changed': { id: string; status: Progress }
  'session.finished': { outcome: Outcome; summary: string }
}

// Sequence numbers and database IDs stay decimal strings across the HTTP boundary.
export type TraceEvent = {
  [K in keyof Payloads]: {
    v: 1
    seq: string
    operation_id: string
    type: K
    payload: Payloads[K]
    created_at?: string
  }
}[keyof Payloads]

export interface TraceNode extends Partial<FileFields> {
  id: string
  parent_id?: string
  kind: 'root' | NewNode['kind']
  label: string
  created_seq: string
  status?: Progress
}
export type TraceEdge = Omit<Link, 'kind'> & { kind: 'contains' | Link['kind']; source_seq: string }
export type Check = Report & { source_seq: string }
export interface Binding {
  agent: string
  task_id?: string
  import_job_id?: string
  revision_sha?: string
}
export interface Session extends Binding {
  id: string
  project_id: string
  title: string
  status: Status
  last_seq: string
  updated_at?: string
}
export interface Graph extends Binding {
  status: Status
  as_of_seq: string
  nodes: TraceNode[]
  edges: TraceEdge[]
  checks: Check[]
  summary?: string
}
export interface EventPage {
  events: TraceEvent[]
  has_more: boolean
  last_seq: string
  status: Status
}

export const demoEvents = fixture.events.map((event, index) => ({
  ...event,
  seq: String(index + 1),
})) as TraceEvent[]
export const demoId = fixture.session_id
