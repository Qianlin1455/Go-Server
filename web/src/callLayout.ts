import { Graph, layout, type GraphLabel, type Point } from '@dagrejs/dagre'
import { alignAdjacentRanks, type Box } from './callOrder'
import { cardSize, place, type LayoutNode, type LayoutRequest, type Placement } from './layout'

export type CallPath = { d: string; x: number; y: number; arrowSize: number }
export interface CallLayout {
  placements: Placement[]
  paths: Map<string, CallPath>
}

type Port = Point & { neighbor: number; lane: number; step: number }
type Format = (x: number, y: number) => string

// A disconnected chain gets its own band, in first-event order. Don't let a
// new independent investigation reorder the nodes of an existing one.
function components({ nodes, edges }: LayoutRequest) {
  const neighbors = new Map(nodes.map((node) => [node.id, [] as string[]]))
  for (const { from, to } of edges) {
    neighbors.get(from)!.push(to)
    neighbors.get(to)!.push(from)
  }
  type Group = Pick<LayoutRequest, 'nodes' | 'edges'>
  const groups: Group[] = []
  const owners = new Map<string, Group>()
  for (const node of nodes) {
    if (!owners.has(node.id)) {
      const group: Group = { nodes: [], edges: [] }
      groups.push(group)
      const pending = [node.id]
      while (pending.length) {
        const id = pending.pop()!
        if (owners.has(id)) continue
        owners.set(id, group)
        for (const neighbor of neighbors.get(id)!) pending.push(neighbor)
      }
    }
    owners.get(node.id)!.nodes.push(node)
  }
  for (const edge of edges) owners.get(edge.from)!.edges.push(edge)
  return groups
}

// A long Dagre edge has one waypoint at every intermediate rank, with
// half-rank points between them. Stay flat through the full width of that
// rank. Only bend in the empty gutter, including when the edge runs backwards.
function route(start: Point, end: Point, points: Point[], halfRank: number, xy: Format) {
  const sign = Math.sign(end.x - start.x)
  let path = 'M' + xy(start.x, start.y)
  let last = start
  function bend(x: number, y: number) {
    const mid = (x + last.x) / 2
    path += last.y === y ? ' L' + xy(x, y) : ' C' + xy(mid, last.y) + ' ' + xy(mid, y) + ' ' + xy(x, y)
  }
  for (let i = 2; i < points.length - 1; i += 2) {
    const { x, y } = points[i]
    bend(x - sign * halfRank, y)
    last = { x: x + sign * halfRank, y }
    path += ' L' + xy(last.x, y)
  }
  bend(end.x - sign * 16, end.y)
  return path + ' L' + xy(end.x - sign * 3, end.y)
}

export function layoutCalls(input: LayoutRequest): CallLayout {
  const horizontal = input.direction === 'horizontal'
  const placements: Placement[] = []
  const paths = new Map<string, CallPath>()
  const halfRank = (horizontal ? cardSize.rootWidth : cardSize.height) / 2
  let offset = 0
  // Work in the same rank coordinates for desktop and mobile. Transpose only
  // at the boundary so a path and its endpoints always use the same transform.
  const xy: Format = (x, y) => (horizontal ? x + ',' + (y + offset) : y + offset + ',' + x)
  function addPath(seq: string, start: Point, d: string, step = 17) {
    const { x, y } = start
    paths.set(seq, {
      d,
      x: horizontal ? x : y + offset,
      y: horizontal ? y + offset : x,
      arrowSize: Math.max(10, Math.min(32, Math.floor(step * 2))),
    })
  }
  for (const group of components(input)) {
    const graph = new Graph<GraphLabel, Box, { points: Point[] }>({ multigraph: true }).setGraph({
      rankdir: 'LR',
      nodesep: 38,
      ranksep: horizontal ? 88 : 72,
      edgesep: 36,
    })
    const key = new Map(group.nodes.map((n) => [n.id, 'n' + n.created_seq]))
    const getBox = (node: LayoutNode) => {
      const width = node.kind === 'root' ? cardSize.rootWidth : cardSize.width
      return {
        x: 0,
        y: 0,
        width: horizontal ? width : cardSize.height,
        height: horizontal ? cardSize.height : width,
      }
    }
    for (const n of group.nodes) graph.setNode(key.get(n.id)!, getBox(n))
    const loopCounts = new Map<string, number>()
    for (const { from, to, source_seq } of group.edges) {
      if (from !== to) graph.setEdge(key.get(from)!, key.get(to)!, { points: [] }, source_seq)
      else loopCounts.set(from, (loopCounts.get(from) ?? 0) + 1)
    }
    layout(graph)
    alignAdjacentRanks(graph)
    for (const n of group.nodes) {
      const box = graph.node(key.get(n.id)!)
      const x = box.x - box.width / 2
      const y = box.y - box.height / 2 + offset
      placements.push(horizontal ? place(n, x, y) : place(n, y, x))
    }
    const sides = new Map<string, { box: Box; ports: Port[] }>()
    function port(id: string, side: number, neighbor: number, lane: number) {
      const box = graph.node(id)
      const point: Port = { x: box.x + (side * box.width) / 2, y: box.y, neighbor, lane, step: 17 }
      const name = id + ':' + side
      if (!sides.has(name)) sides.set(name, { box, ports: [] })
      sides.get(name)!.ports.push(point)
      return point
    }
    const connections = []
    const loops = new Map<string, number>()
    for (const edge of group.edges) {
      const from = key.get(edge.from)!
      const to = key.get(edge.to)!
      const a = graph.node(from)
      const b = graph.node(to)
      if (from === to) {
        // Put recursive calls just outside the top of the card in the row gap.
        const index = loops.get(from) ?? 0
        loops.set(from, index + 1)
        const top = a.y - a.height / 2
        const count = loopCounts.get(edge.from)!
        const ratio = index / Math.max(count - 1, 1)
        const w = 15 + ratio * (a.width / 2 - 22)
        const y = top - 23 - ratio * 11
        addPath(
          edge.source_seq,
          { x: a.x - w, y: top },
          'M' +
            xy(a.x - w, top) +
            ' C' +
            xy(a.x - w, y) +
            ' ' +
            xy(a.x + w, y) +
            ' ' +
            xy(a.x + w, top - 3),
          count === 1 ? 17 : (a.width / 2 - 22) / (count - 1),
        )
        continue
      }
      const side = Math.sign(b.x - a.x)
      const points = graph.edge(from, to, edge.source_seq)!.points
      const start = port(from, side, points.length > 3 ? points[2].y : b.y, points[1].y)
      const end = port(to, -side, points.length > 3 ? points.at(-3)!.y : a.y, points.at(-2)!.y)
      connections.push({ start, end, points, seq: edge.source_seq })
    }
    // Spread fan-in, reciprocal and parallel edges. The last short straight
    // segment leaves the arrow tip clear of the destination border.
    for (const { box, ports } of sides.values()) {
      ports.sort((a, b) => a.neighbor - b.neighbor || a.lane - b.lane)
      const step = Math.min(17, (box.height - 18) / Math.max(ports.length - 1, 1))
      ports.forEach((p, i) => {
        p.y += (i - (ports.length - 1) / 2) * step
        p.step = step
      })
    }
    for (const c of connections)
      addPath(c.seq, c.start, route(c.start, c.end, c.points, halfRank, xy), c.end.step)
    offset += graph.graph().height! + 54
  }
  return { placements, paths }
}
