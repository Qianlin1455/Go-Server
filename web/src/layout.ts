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
  const prefix =
    previous.length > 0 &&
    nodes.length >= previous.length &&
    previous.every((p, i) => p.id === 'n' + nodes[i].created_seq)
  const axis = (p: Placement) => (horizontal ? p.position.y : p.position.x + (p.width - width) / 2)

  // A free card slot isn't enough. All elbows from one parent share a trunk
  // in the gutter. Keep its full interval disjoint from the neighboring ones.
  if (prefix && nodes.length - previous.length <= 64) {
    const next = previous.slice()
    const ranks = new Map<
      number,
      { occupied: Set<number>; bands: Map<number, { lo: number; hi: number }> }
    >()
    const depth = (p: Placement) => (horizontal ? p.position.x : p.position.y)
    const lane = (p: Placement) => Math.round((axis(p) * 2) / cross)
    function rankAt(rank: number) {
      if (!ranks.has(rank)) ranks.set(rank, { occupied: new Set(), bands: new Map() })
      return ranks.get(rank)!
    }
    function record(p: Placement, anchor: Placement) {
      const { occupied, bands } = rankAt(depth(p))
      const center = lane(anchor)
      const slot = lane(p)
      occupied.add(slot)
      const band = bands.get(center) ?? { lo: center, hi: center }
      band.lo = Math.min(band.lo, slot)
      band.hi = Math.max(band.hi, slot)
      bands.set(center, band)
    }
    for (let i = 1; i < previous.length; i++) record(previous[i], previous[parent[i]])
    for (let i = previous.length; i < nodes.length; i++) {
      const anchor = next[parent[i]]
      const rank = depth(anchor) + (horizontal ? anchor.width + rankGap : height + rankGap)
      const { occupied, bands } = rankAt(rank)
      const center = lane(anchor)
      let lo = -Infinity,
        hi = Infinity
      for (const [other, band] of bands) {
        if (other < center) lo = Math.max(lo, band.hi + 1)
        if (other > center) hi = Math.min(hi, band.lo - 1)
      }
      if (center < lo || center > hi) break
      const free = (n: number) =>
        n >= lo && n <= hi && !occupied.has(n) && !occupied.has(n - 1) && !occupied.has(n + 1)
      let slot = center
      for (let gap = 2; !free(slot) && (center + gap <= hi || center - gap >= lo); gap += 2)
        slot = free(center + gap) ? center + gap : center - gap
      if (!free(slot)) break
      const row = (slot * cross) / 2
      const added = horizontal ? place(nodes[i], rank, row) : place(nodes[i], row, rank)
      next.push(added)
      record(added, anchor)
    }
    if (next.length === nodes.length) return next
  }

  // A late child may need room between two existing families. Repack once
  // rather than routing it across a neighbor. Keep a parent's old center when
  // it is still inside its new span so appended branches don't shift the root.
  const span = new Uint32Array(nodes.length)
  for (let i = nodes.length - 1; i > 0; i--) span[parent[i]] += span[i] || 1
  const first = new Uint32Array(nodes.length)
  const level = new Uint32Array(nodes.length)
  const range = ((span[0] || 1) - 1) * cross
  const start = prefix
    ? Math.max(
        -range,
        previous.reduce((first, p) => Math.min(first, axis(p)), 0),
      )
    : -range / 2
  return nodes.map((node, i) => {
    const size = span[i] || 1
    if (i > 0) {
      const p = parent[i]
      level[i] = level[p] + 1
      first[i] = first[p]
      first[p] += size
    }
    const lo = start + first[i] * cross
    const hi = lo + (size - 1) * cross
    const old = prefix ? previous[i] : undefined
    const row = old ? Math.max(lo, Math.min(hi, axis(old))) : (lo + hi) / 2
    if (old && axis(old) === row) return old
    if (horizontal)
      return place(node, level[i] * (width + rankGap) + (i === 0 ? 0 : rootWidth - width), row)
    return place(node, row - (i === 0 ? (rootWidth - width) / 2 : 0), level[i] * (height + rankGap))
  })
}
