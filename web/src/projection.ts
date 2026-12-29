import type { Graph, TraceEvent, TraceEdge, TraceNode } from './protocol'

export const emptyGraph: Graph = {
  nodes: [],
  edges: [],
  checks: [],
  agent: '',
  status: 'running',
  as_of_seq: '0',
}
export const linkKey = (edge: Omit<TraceEdge, 'source_seq'>) =>
  JSON.stringify([edge.kind, edge.from, edge.to, edge.location_id])

export function sequence(text: string) {
  if (typeof text !== 'string' || !/^(0|[1-9][0-9]*)$/.test(text)) throw new Error('事件序号格式错误')
  return BigInt(text)
}

// Copy once per batch. Array order matches Go's OrderedNodes and first appearance of each edge.
export function project(events: readonly TraceEvent[], initial = emptyGraph): Graph {
  if (!events.length) return initial
  const nodes = new Map(initial.nodes.map((node) => [node.id, node]))
  const links = new Set(initial.edges.map(linkKey))
  const graph: Graph = { ...initial, edges: [...initial.edges], checks: [...initial.checks] }

  function lookup(id: string): TraceNode {
    const node = nodes.get(id)
    if (!node) throw new Error('事件引用了不存在的节点')
    return node
  }

  let cursor = sequence(initial.as_of_seq)
  for (const event of events) {
    const { seq } = event
    const next = sequence(seq)
    if (next <= cursor) continue
    if (next !== cursor + 1n) throw new Error('缺少事件 #' + (cursor + 1n))
    if (
      event.v !== 1 ||
      graph.status !== 'running' ||
      (cursor === 0n) !== (event.type === 'session.started')
    )
      throw new Error('事件版本或执行状态错误')

    switch (event.type) {
      case 'session.started': {
        const { title, agent, task_id, import_job_id } = event.payload
        graph.agent = agent
        if (task_id) graph.task_id = task_id
        if (import_job_id) graph.import_job_id = import_job_id
        nodes.set('root', { id: 'root', kind: 'root', label: title, created_seq: seq })
        break
      }
      case 'node.added': {
        const node = event.payload
        if (nodes.has(node.id)) throw new Error('节点已存在')
        lookup(node.parent_id)
        const added: TraceNode = { ...node, created_seq: seq }
        if (node.kind === 'feature') added.status = 'running'
        nodes.set(node.id, added)
        graph.edges.push({ from: node.parent_id, to: node.id, kind: 'contains', source_seq: seq })
        break
      }
      case 'edge.added': {
        const edge = event.payload
        lookup(edge.from)
        lookup(edge.to)
        if (edge.location_id && lookup(edge.location_id).kind !== 'file')
          throw new Error('调用位置必须是文件')
        const key = linkKey(edge)
        if (!links.has(key)) {
          graph.edges.push({ ...edge, source_seq: seq })
          links.add(key)
        }
        break
      }
      case 'check.reported':
        lookup(event.payload.node_id)
        graph.checks.push({ ...event.payload, source_seq: seq })
        break
      case 'node.status_changed': {
        const { id, status } = event.payload
        const node = lookup(id)
        const valid =
          node.status === 'running'
            ? status === 'blocked' || status === 'done'
            : node.status === 'blocked' && status === 'running'
        if (node.kind !== 'feature' || !valid) throw new Error('功能状态不能这样变更')
        nodes.set(id, { ...node, status })
        break
      }
      case 'session.finished':
        graph.status = event.payload.outcome
        graph.summary = event.payload.summary
        break
      default:
        throw new Error('无法识别的事件')
    }
    cursor = next
    graph.as_of_seq = seq
  }
  graph.nodes = [...nodes.values()]
  return graph
}

export type View = 'tree' | 'calls'
export function visibleGraph(graph: Graph, view: View, collapsed: ReadonlySet<string>) {
  if (view === 'calls') {
    const edges = graph.edges.filter((edge) => edge.kind !== 'contains')
    const connected = new Set(edges.flatMap((edge) => [edge.from, edge.to]))
    return { nodes: graph.nodes.filter((node) => connected.has(node.id)), edges }
  }
  const hidden = new Set<string>()
  // Parents necessarily precede children. A single pass hides arbitrary depth.
  const nodes = graph.nodes.filter((node) => {
    if (node.parent_id && (collapsed.has(node.parent_id) || hidden.has(node.parent_id))) {
      hidden.add(node.id)
      return false
    }
    return true
  })
  return { nodes, edges: graph.edges.filter((edge) => edge.kind === 'contains' && !hidden.has(edge.to)) }
}
