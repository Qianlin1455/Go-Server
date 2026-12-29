import { expect, it } from 'vitest'
import { layoutCalls } from '../src/callLayout'
import { cardSize, positionNodes, type LayoutNode, type Placement } from '../src/layout'

const directions = ['horizontal', 'vertical'] as const

function item(i: number, parent?: string): LayoutNode {
  return { id: 'item' + i, kind: i ? 'symbol' : 'root', created_seq: String(i + 1), parent_id: parent }
}

it.each(directions)(
  'keeps every parent trunk separate even when earlier branches grow (%s)',
  (direction) => {
    const nodes = [item(0)]
    function add(parent: LayoutNode) {
      const child = item(nodes.length, parent.id)
      nodes.push(child)
      return child
    }
    const branch = add(nodes[0])
    const groups = Array.from({ length: 18 }, () => add(branch))
    const children = groups.map(add)
    for (let i = 0; i < 36; i++) {
      const node = add(groups[(i * 7) % groups.length])
      add(node)
      add(children[(i * 5) % children.length])
    }
    const sideways = direction === 'horizontal'
    const center = (p: Placement) =>
      sideways ? p.position.y + p.height / 2 : p.position.x + p.width / 2
    const depth = (p: Placement) => (sideways ? p.position.x : p.position.y)
    const gap = (sideways ? cardSize.height : cardSize.width) + cardSize.rowGap
    for (const batch of [1, 7, 65]) {
      let previous: Placement[] = []
      for (let n = 1; n < nodes.length + batch; n += batch) {
        const prefix = nodes.slice(0, n)
        const layout = positionNodes(prefix, [], direction, previous)
        const ids = new Map(prefix.map((v, i) => [v.id, layout[i]]))
        const ranks = new Map<number, number[]>()
        const trunks = new Map<Placement, number[]>()
        for (const [i, p] of layout.entries()) {
          const rank = depth(p)
          if (!ranks.has(rank)) ranks.set(rank, [])
          ranks.get(rank)!.push(center(p))
          if (!i) continue
          const owner = ids.get(prefix[i].parent_id!)!
          if (!trunks.has(owner)) trunks.set(owner, [center(owner)])
          trunks.get(owner)!.push(center(p))
        }
        for (const rows of ranks.values()) {
          rows.sort((a, b) => a - b)
          expect(rows.every((r, i) => !i || r - rows[i - 1] >= gap)).toBe(true)
        }
        const ordered = [...trunks].sort(([p], [q]) => depth(p) - depth(q) || center(p) - center(q))
        for (let i = 1; i < ordered.length; i++) {
          const [a, first] = ordered[i - 1],
            [b, second] = ordered[i]
          if (depth(a) === depth(b)) expect(Math.max(...first)).toBeLessThan(Math.min(...second))
        }
        if (previous.length) expect(layout[0]).toBe(previous[0])
        previous = layout
      }
    }
  },
)

it.each(directions)(
  'does not weave independent ordered flows through a shared callee (%s)',
  (direction) => {
    // Multiple entry points merge into one function, and one caller has a
    // second target. The sibling target must be placed on the outside.
    const nodes = Array.from({ length: 14 }, (_, i) => item(i + 1))
    const links = [
      [0, 5],
      [1, 6],
      [2, 7],
      [3, 8],
      [4, 9],
      [6, 10],
      [5, 11],
      [6, 11],
      [7, 11],
      [8, 11],
      [9, 11],
      [12, 13],
    ]
    const edges = links.map(([from, to], i) => ({
      from: nodes[from].id,
      to: nodes[to].id,
      source_seq: String(50 + i),
    }))
    const first = layoutCalls({ nodes: nodes.slice(0, 12), edges: edges.slice(0, -1), direction })
    const result = layoutCalls({ nodes, edges, direction })
    expect(result.placements.slice(0, 12)).toEqual(first.placements)
    for (const [key, path] of first.paths) expect(result.paths.get(key)).toEqual(path)
    const col = (i: number) => result.placements[i].position[direction === 'horizontal' ? 'x' : 'y']
    const row = (i: number) => result.placements[i].position[direction === 'horizontal' ? 'y' : 'x']
    for (const [a, b] of links) {
      expect(col(a)).toBeLessThan(col(b))
      for (const [c, d] of links)
        if (col(a) === col(c) && col(b) === col(d))
          expect((row(a) - row(c)) * (row(b) - row(d)) < 0).toBe(false)
    }
  },
)

it('gives recursive edges with distinct source locations independent paths', () => {
  const nodes = [item(4)]
  const edges = Array.from({ length: 8 }, (_, i) => ({
    from: nodes[0].id,
    to: nodes[0].id,
    source_seq: String(51 + i),
  }))
  const { placements, paths } = layoutCalls({ nodes, edges, direction: 'horizontal' })
  expect(placements).toHaveLength(1)
  expect(new Set([...paths.values()].map((p) => p.d)).size).toBe(edges.length)
})
