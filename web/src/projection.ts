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

// Immutable array identities let status/check updates reuse the unchanged
// parts of the graph. Weak keys do not pin old timeline snapshots or sessions.
const nodeIndexes = new WeakMap<TraceNode[], Map<string, number>>()
function indexNodes(nodes: TraceNode[]) {
  let index = nodeIndexes.get(nodes)
  if (!index) {
    index = new Map(nodes.map((n, i) => [n.id, i]))
    nodeIndexes.set(nodes, index)
  }
  return index
}

// Copy only the arrays actually changed, at most once per batch. Array order
// matches Go's OrderedNodes and first appearance of each edge.
export function project(events: readonly TraceEvent[], initial = emptyGraph): Graph {
  if (!events.length) return initial
  const graph: Graph = { ...initial }
  const original = indexNodes(initial.nodes)
  let nodes = original
  let links: Set<string> | undefined

  function addNode(node: TraceNode) {
    if (nodes === original) nodes = new Map(original)
    if (graph.nodes === initial.nodes) graph.nodes = initial.nodes.slice()
    nodes.set(node.id, graph.nodes.length)
    graph.nodes.push(node)
  }
  function addEdge(edge: TraceEdge) {
    if (graph.edges === initial.edges) graph.edges = initial.edges.slice()
    graph.edges.push(edge)
  }

  function lookup(id: string): TraceNode {
    const index = nodes.get(id)
    if (index === undefined) throw new Error('事件引用了不存在的节点')
    return graph.nodes[index]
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
        addNode({ id: 'root', kind: 'root', label: title, created_seq: seq })
        break
      }
      case 'node.added': {
        const node = event.payload
        if (nodes.has(node.id)) throw new Error('节点已存在')
        lookup(node.parent_id)
        const added: TraceNode = { ...node, created_seq: seq }
        if (node.kind === 'feature') added.status = 'running'
        addNode(added)
        addEdge({ from: node.parent_id, to: node.id, kind: 'contains', source_seq: seq })
        break
      }
      case 'edge.added': {
        const edge = event.payload
        lookup(edge.from)
        lookup(edge.to)
        if (edge.location_id && lookup(edge.location_id).kind !== 'file')
          throw new Error('调用位置必须是文件')
        const key = linkKey(edge)
        links ??= new Set(initial.edges.filter((e) => e.kind !== 'contains').map(linkKey))
        if (!links.has(key)) {
          addEdge({ ...edge, source_seq: seq })
          links.add(key)
        }
        break
      }
      case 'check.reported':
        lookup(event.payload.node_id)
        if (graph.checks === initial.checks) graph.checks = initial.checks.slice()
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
        if (graph.nodes === initial.nodes) graph.nodes = initial.nodes.slice()
        graph.nodes[nodes.get(id)!] = { ...node, status }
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
  if (graph.as_of_seq === initial.as_of_seq) return initial
  nodeIndexes.set(graph.nodes, nodes)
  return graph
}

export type View = 'tree' | 'calls'
export function visibleGraph(graph: Graph, view: View, collapsed: ReadonlySet<string>) {
  if (view === 'calls') {
    const edges = graph.edges.filter((edge) => edge.kind !== 'contains')
    const connected = new Set(edges.flatMap((edge) => [edge.from, edge.to]))
    return { nodes: graph.nodes.filter((node) => connected.has(node.id)), edges }
  }
  if (!collapsed.size)
    return { nodes: graph.nodes, edges: graph.edges.filter((edge) => edge.kind === 'contains') }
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
