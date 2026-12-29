import type { TraceNode, TraceEdge } from './protocol'

export type Direction = 'horizontal' | 'vertical'
export const cardSize = { width: 208, rootWidth: 222, height: 76, rankGap: 48, rowGap: 24 }
export type LayoutNode = Pick<TraceNode, 'id' | 'kind' | 'created_seq' | 'parent_id'>
export type LayoutEdge = Pick<TraceEdge, 'from' | 'to' | 'source_seq'>
export interface LayoutRequest {
  nodes: LayoutNode[]
  edges: LayoutEdge[]
  direction: Direction
}
export interface Placement {
  id: string
  width: number
  height: number
  position: { x: number; y: number }
}

const { width, height, rootWidth, rankGap, rowGap } = cardSize

export function place(node: LayoutNode, x: number, y: number): Placement {
  return {
    id: 'n' + node.created_seq,
    width: node.kind === 'root' ? rootWidth : width,
    height,
    position: { x, y },
  }
}

// A contains graph is already a rooted tree in parent-first order. Its vertical
// extent is the sum of its children's extents. Two linear passes suffice, even
// for a deep chain, and preserve the reported order of sibling nodes.
export function positionNodes(
  nodes: LayoutNode[],
  _edges: LayoutEdge[],
  direction: Direction = 'horizontal',
  previous: Placement[] = [],
): Placement[] {
  if (!nodes.length) return []
  const horizontal = direction === 'horizontal'
  const cross = horizontal ? height + rowGap : width + rowGap
  const byId = new Map(nodes.map((n, i) => [n.id, i]))
  const parent = nodes.map((n) => byId.get(n.parent_id ?? '') ?? 0)
  // For short append-only bursts keep every displayed node pinned. Allocate the
  // nearest free lane around the parent, including half-lanes in the old layout.
  if (
    previous.length &&
    nodes.length >= previous.length &&
    nodes.length - previous.length <= 64 &&
    previous.every((p, i) => p.id === 'n' + nodes[i].created_seq)
  ) {
    const next = previous.slice()
    const lanes = new Map<number, Set<number>>()
    const primary = (p: Placement) => (horizontal ? p.position.x : p.position.y)
    const secondary = (p: Placement) =>
      horizontal ? p.position.y : p.position.x + (p.width - width) / 2
    const lane = (p: Placement) => Math.round((secondary(p) * 2) / cross)
    for (const p of previous) {
      const rank = primary(p)
      if (!lanes.has(rank)) lanes.set(rank, new Set())
      lanes.get(rank)!.add(lane(p))
    }
    for (let i = previous.length; i < nodes.length; i++) {
      const anchor = next[parent[i]]
      const rank = primary(anchor) + (horizontal ? anchor.width + rankGap : height + rankGap)
      const occupied = lanes.get(rank) ?? new Set<number>()
      const free = (n: number) => !occupied.has(n) && !occupied.has(n - 1) && !occupied.has(n + 1)
      const center = lane(anchor)
      let slot = center
      for (let gap = 2; !free(slot); gap += 2) slot = free(center + gap) ? center + gap : center - gap
      occupied.add(slot)
      lanes.set(rank, occupied)
      const row = (slot * cross) / 2
      next.push(horizontal ? place(nodes[i], rank, row) : place(nodes[i], row, rank))
    }
    return next
  }
  const span = new Uint32Array(nodes.length)
  for (let i = nodes.length - 1; i > 0; i--) span[parent[i]] += span[i] || 1
  const first = new Uint32Array(nodes.length)
  const level = new Uint32Array(nodes.length)
  const rootCenter = (span[0] || 1) / 2
  return nodes.map((node, i) => {
    const size = span[i] || 1
    if (i > 0) {
      const p = parent[i]
      level[i] = level[p] + 1
      first[i] = first[p]
      first[p] += size
    }
    const row = (first[i] + size / 2 - rootCenter) * cross
    if (horizontal)
      return place(node, level[i] * (width + rankGap) + (i === 0 ? 0 : rootWidth - width), row)
    return place(node, row - (i === 0 ? (rootWidth - width) / 2 : 0), level[i] * (height + rankGap))
  })
}

// A cheap, deterministic fallback when worker loading is blocked by the host.
export function gridLayout({ nodes, direction }: LayoutRequest) {
  const columns = Math.max(1, Math.ceil(Math.sqrt(nodes.length)))
  return nodes.map((node, i) => {
    const col = i % columns
    const row = Math.floor(i / columns)
    return place(
      node,
      (direction === 'horizontal' ? col : row) * (rootWidth + rankGap),
      (direction === 'horizontal' ? row : col) * (height + rankGap),
    )
  })
}
