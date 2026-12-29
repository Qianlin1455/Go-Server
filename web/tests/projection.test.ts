import { expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { project, visibleGraph } from '../src/projection'
import { demoEvents as events } from '../src/protocol'

it('matches Go Replay for all ten prefixes', () => {
  const raw = execFileSync('go', ['run', 'tests/go-reference.go'], { encoding: 'utf8' })
  const reference = raw
    .trim()
    .split(/\r?\n/)
    .map((line) => JSON.parse(line))
  expect(reference).toHaveLength(10)
  for (const [i, expected] of reference.entries()) {
    const graph = project(events.slice(0, i + 1))
    const nodes = graph.nodes.map((n) => ({
      ID: n.id,
      Kind: n.kind,
      ParentID: n.parent_id ?? '',
      Label: n.label,
      Status: n.status ?? '',
      Path: n.path ?? '',
      Action: n.action ?? '',
      CreatedSeq: Number(n.created_seq),
      LineStart: n.line_start ?? 0,
      LineEnd: n.line_end ?? 0,
    }))
    const edges = graph.edges.map((e) => ({
      From: e.from,
      To: e.to,
      Kind: e.kind,
      LocationID: e.location_id ?? '',
      SourceSeq: Number(e.source_seq),
    }))
    const checks = graph.checks.map((c) => ({
      NodeID: c.node_id,
      Name: c.name,
      Result: c.result,
      Summary: c.summary,
      SourceSeq: Number(c.source_seq),
    }))
    expect([
      nodes,
      edges.length ? edges : null,
      checks.length ? checks : null,
      graph.status,
      i + 1,
      graph.summary ?? '',
      graph.agent,
    ]).toEqual(expected)
    expect(graph.as_of_seq).toBe(String(i + 1))
  }
}, 60000)

it('keeps history immutable for every split, including retried pages', () => {
  const expected = project(events)
  for (let i = 0; i <= 10; i++) {
    const initial = project(events.slice(0, i))
    const copy = structuredClone(initial)
    expect(project(events.slice(i), initial)).toEqual(expected)
    expect(project(events, initial)).toEqual(expected)
    expect(initial).toEqual(copy)
  }
})

it('preserves the first edge and all check reports', () => {
  const g = project([...events.slice(0, 8), { ...events[6], seq: '9' }, { ...events[7], seq: '10' }])
  expect(g.edges).toHaveLength(6)
  expect(g.edges.at(-1)?.source_seq).toBe('7')
  expect(g.checks.map((c) => c.source_seq)).toEqual(['8', '10'])
})

it('hides future links, filters endpoints and folds entire subtrees', () => {
  const collapsed = new Set(['evidence'])
  expect(visibleGraph(project(events.slice(0, 6)), 'calls', collapsed)).toEqual({ nodes: [], edges: [] })
  const calls = visibleGraph(project(events.slice(0, 7)), 'calls', collapsed)
  expect(calls.nodes.map((n) => n.id)).toEqual(['ask-api', 'ask-service'])
  expect(calls.edges.map((e) => e.kind)).toEqual(['calls'])
  expect(visibleGraph(project(events), 'tree', collapsed).nodes.map((n) => n.id)).toEqual([
    'root',
    'evidence',
  ])
  expect(visibleGraph(project(events), 'tree', new Set()).edges).toHaveLength(5)
})

it('rejects gaps, invalid parents and new events after finish', () => {
  expect(() => project([events[0], events[2]])).toThrow(/缺少事件/)
  expect(() => project([events[0], { ...events[2], seq: '2' }])).toThrow(/节点/)
  expect(() => project([{ ...events[1], seq: '11' }], project(events))).toThrow(/状态/)
})
