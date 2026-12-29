import {
  Binary,
  Braces,
  CircleCheck,
  CircleDashed,
  CirclePause,
  CircleX,
  FileCode2,
  FolderGit2,
  GitBranch,
  Hexagon,
  Network,
  Route,
  Waypoints,
} from 'lucide-react'
import { RunningRose } from './RoseLoader'
import type { Progress, Status, TraceEvent, TraceNode } from './protocol'

export const kinds = {
  root: { name: '执行', icon: Route },
  feature: { name: '功能', icon: Hexagon },
  api: { name: '接口', icon: Waypoints },
  symbol: { name: '符号', icon: Braces },
  file: { name: '文件', icon: FileCode2 },
}
const states = {
  running: { name: '执行中', icon: RunningRose },
  done: { name: '已完成', icon: CircleCheck },
  blocked: { name: '受阻', icon: CirclePause },
  completed: { name: '已结束', icon: CircleCheck },
  failed: { name: '失败', icon: CircleX },
  cancelled: { name: '已取消', icon: CirclePause },
  not_run: { name: '未运行', icon: CircleDashed },
  passed: { name: '通过', icon: CircleCheck },
}
export function StatusLabel({ status }: { status: keyof typeof states }) {
  const { name, icon: Icon } = states[status]
  return (
    <span className={'status ' + status}>
      <Icon size={14} />
      {name}
    </span>
  )
}
export const edgeNames = { contains: '包含', calls: '调用', imports: '导入' }
export const actionNames = { read: '读取', create: '创建', modify: '修改', delete: '删除' }
export function KindIcon({ kind, size = 16 }: { kind: TraceNode['kind']; size?: number }) {
  const Icon = kinds[kind].icon
  return <Icon className={'kind ' + kind} size={size} />
}
export function lines(location: { line_start?: number; line_end?: number }) {
  return location.line_start
    ? 'L' +
        location.line_start +
        (location.line_end !== location.line_start ? '–' + location.line_end : '')
    : ''
}
export function nodeState(node: TraceNode, status: Status): Progress | Status | undefined {
  return node.kind === 'root' ? status : node.status
}
// Events register parents before children. Only traverse the current replay frame.
export function filesInBranch(nodes: TraceNode[], id: string) {
  const branch = new Set([id])
  return nodes.filter((n) => {
    if (n.parent_id && branch.has(n.parent_id)) branch.add(n.id)
    return n.kind === 'file' && branch.has(n.id)
  })
}
export function eventInfo(event: TraceEvent) {
  switch (event.type) {
    case 'session.started':
      return { name: '开始执行', icon: FolderGit2, id: 'root' }
    case 'node.added':
      return {
        name: '添加' + kinds[event.payload.kind].name,
        icon: kinds[event.payload.kind].icon,
        id: event.payload.id,
      }
    case 'edge.added':
      return { name: '记录' + edgeNames[event.payload.kind], icon: GitBranch, id: event.payload.from }
    case 'node.status_changed':
      return { name: '功能' + states[event.payload.status].name, icon: Network, id: event.payload.id }
    case 'check.reported':
      return { name: '报告检查', icon: Binary, id: event.payload.node_id }
    case 'session.finished':
      return {
        name: '执行' + states[event.payload.outcome].name,
        icon: states[event.payload.outcome].icon,
        id: 'root',
      }
  }
}
