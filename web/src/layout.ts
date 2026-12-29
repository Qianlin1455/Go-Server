import { graphlib, layout } from '@dagrejs/dagre'
import type { TraceNode, TraceEdge } from './protocol'
export function positionNodes(nodes: TraceNode[], edges: TraceEdge[]) {
  const flow = new graphlib.Graph({ multigraph: true }).setGraph({
    rankdir: 'TB',
    nodesep: 44,
    ranksep: 51,
  })
  // Never use untrusted node IDs as layout keys, object properties or selectors.
  const ids = new Map(nodes.map((n) => [n.id, 'n' + n.created_seq]))
  for (const node of nodes)
    flow.setNode(ids.get(node.id)!, { width: node.kind === 'root' ? 324 : 254, height: 82 })
  for (const edge of edges) flow.setEdge(ids.get(edge.from)!, ids.get(edge.to)!, {}, edge.source_seq)
  layout(flow)
  return nodes.map((node) => {
    const id = ids.get(node.id)!
    const { x, y, width, height } = flow.node(id)
    return { id, width, height, position: { x: x - width / 2, y: y - height / 2 } }
  })
}
