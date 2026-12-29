import { graphlib, layout } from '@dagrejs/dagre'
import { cardSize, place, type LayoutRequest } from './layout'

// Only the directed call/import graph can contain cycles. Dagre receives generated
// sequence keys, never the labels, source paths, credentials or event payloads.
self.onmessage = ({ data: { nodes, edges, direction } }: MessageEvent<LayoutRequest>) => {
  const graph = new graphlib.Graph({ multigraph: true }).setGraph({
    rankdir: direction === 'horizontal' ? 'LR' : 'TB',
    nodesep: cardSize.rowGap,
    ranksep: Math.max(88, cardSize.rankGap),
  })
  const ids = new Map(nodes.map((n) => [n.id, 'n' + n.created_seq]))
  for (const n of nodes)
    graph.setNode(ids.get(n.id)!, {
      width: n.kind === 'root' ? cardSize.rootWidth : cardSize.width,
      height: cardSize.height,
    })
  for (const e of edges) graph.setEdge(ids.get(e.from)!, ids.get(e.to)!, {}, e.source_seq)
  layout(graph)
  self.postMessage(
    nodes.map((n) => {
      const { x, y, width, height } = graph.node(ids.get(n.id)!)
      return place(n, x - width / 2, y - height / 2)
    }),
  )
}
