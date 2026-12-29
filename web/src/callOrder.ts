import type { Graph, GraphLabel, Point } from '@dagrejs/dagre'

export type Box = Point & { width: number; height: number }
export type CallGraph = Graph<GraphLabel, Box, { points: Point[] }>

// For adjacent ranks two disjoint edges cross iff their endpoints have
// opposite orders. Propagate each ordering to the next and previous ranks,
// and include its transitive consequences within the rank. This is a bounded
// refinement, not a planarity requirement. Keep Dagre's original arrangement
// for long routes, cycles, dense ranks or inconsistent constraints.
export function alignAdjacentRanks(graph: CallGraph) {
  if (graph.edgeCount() < 2 || graph.edgeCount() > 256) return
  const columns = new Map<number, Box[]>()
  const incoming = new Map<Box, Set<Box>>()
  const outgoing = new Map<Box, Set<Box>>()
  const below = new Map<Box, Set<Box>>()
  for (const id of graph.nodes()) {
    const box = graph.node(id)
    if (!columns.has(box.x)) columns.set(box.x, [])
    columns.get(box.x)!.push(box)
    incoming.set(box, new Set())
    outgoing.set(box, new Set())
    below.set(box, new Set())
  }
  for (const edge of graph.edges()) {
    const a = graph.node(edge.v)
    const b = graph.node(edge.w)
    if (a.x >= b.x || graph.edge(edge).points.length !== 3) return
    incoming.get(b)!.add(a)
    outgoing.get(a)!.add(b)
  }
  const ranks = [...columns.values()].sort((a, b) => b[0].x - a[0].x)
  if (ranks.reduce((total, rank) => total + rank.length ** 2, 0) > 4096) return
  for (const rank of ranks) {
    rank.sort((a, b) => a.y - b.y)
    for (let i = 0; i < rank.length; i++)
      for (let j = i + 1; j < rank.length; j++) {
        if (below.get(rank[j])!.has(rank[i])) continue
        const pending: [Box, Box][] = [[rank[i], rank[j]]]
        while (pending.length) {
          const [a, b] = pending.pop()!
          if (below.get(a)!.has(b)) continue
          if (below.get(b)!.has(a)) return
          below.get(a)!.add(b)
          for (const side of [incoming, outgoing]) {
            for (const u of side.get(a)!) for (const v of side.get(b)!) if (u !== v) pending.push([u, v])
          }
          for (const other of columns.get(a.x)!) {
            if (below.get(other)!.has(a)) pending.push([other, b])
            if (below.get(b)!.has(other)) pending.push([a, other])
          }
        }
      }
  }

  // Assign the existing row slots only after the whole ordering is valid.
  // Then shorten the runs without ever overtaking the next node.
  for (const rank of ranks) {
    const rows = rank.map((n) => n.y)
    rank.sort((a, b) => below.get(b)!.size - below.get(a)!.size)
    rank.forEach((n, i) => {
      n.y = rows[i]
    })
  }
  const { height, nodesep } = graph.graph()
  for (let pass = 0; pass < 6; pass++) {
    for (const rank of ranks) {
      for (let j = 0; j < rank.length; j++) {
        const i = pass % 2 ? j : rank.length - 1 - j
        const node = rank[i]
        const peers = [...incoming.get(node)!, ...outgoing.get(node)!]
        const center = peers.reduce((y, other) => y + other.y, 0) / peers.length
        const prev = rank[i - 1],
          next = rank[i + 1]
        const lo = (prev ? prev.y + prev.height / 2 + nodesep! : 0) + node.height / 2
        const hi = (next ? next.y - next.height / 2 - nodesep! : height!) - node.height / 2
        node.y = Math.max(lo, Math.min(hi, Math.round(center)))
      }
    }
    ranks.reverse()
  }
}
