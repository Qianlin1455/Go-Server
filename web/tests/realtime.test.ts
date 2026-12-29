import { afterEach, expect, it, vi } from 'vitest'
import { readStream, contiguous } from '../src/feed'
import { layoutCalls } from '../src/callLayout'
import { positionNodes, type Placement } from '../src/layout'
import { demoEvents as events, type TraceNode } from '../src/protocol'
import { project, visibleGraph } from '../src/projection'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

it('reuses immutable arrays on checks, status changes, replay retries and session end', () => {
  const seventh = project(events.slice(0, 7))
  const eighth = project([events[7]], seventh)
  expect(eighth.nodes).toBe(seventh.nodes)
  expect(eighth.edges).toBe(seventh.edges)
  expect(eighth.checks).not.toBe(seventh.checks)
  expect(seventh.checks).toHaveLength(0)
  const ninth = project([events[8]], eighth)
  expect(ninth.nodes[1]).not.toBe(eighth.nodes[1])
  expect(ninth.nodes[0]).toBe(eighth.nodes[0])
  expect(ninth.edges).toBe(eighth.edges)
  expect(ninth.checks).toBe(eighth.checks)
  expect(eighth.nodes[1].status).toBe('running')
  expect(ninth.nodes[1].status).toBe('done')
  const last = project(events, ninth)
  expect(last.nodes).toBe(ninth.nodes)
  expect(last.edges).toBe(ninth.edges)
  expect(last.checks).toBe(ninth.checks)
  expect(project(events, last)).toBe(last)
})

it.each(['horizontal', 'vertical'] as const)(
  'keeps append-only positions fixed without collisions (%s)',
  (direction) => {
    const { nodes, edges } = visibleGraph(project(events), 'tree', new Set())
    const initial = positionNodes(nodes, edges, direction)
    expect(initial[2].position[direction === 'horizontal' ? 'x' : 'y']).toBeGreaterThan(
      initial[1].position[direction === 'horizontal' ? 'x' : 'y'],
    )
    const more = nodes.slice()
    let positions = initial
    for (let n = 0; n < 42; n++) {
      const previous = positions
      const parent = more[n % 6]
      more.push({
        id: 'added' + n,
        created_seq: String(11 + n),
        kind: 'api',
        label: 'New',
        parent_id: parent.id,
      })
      positions = positionNodes(more, edges, direction, positions)
      expect(positions.slice(0, previous.length).every((p, i) => p === previous[i])).toBe(true)
    }
    function overlaps(a: Placement, b: Placement) {
      return (
        a.position.x < b.position.x + b.width &&
        b.position.x < a.position.x + a.width &&
        a.position.y < b.position.y + b.height &&
        b.position.y < a.position.y + a.height
      )
    }
    for (const layout of [
      positions,
      positionNodes(more, edges, direction),
      layoutCalls({ nodes: more, edges, direction }).placements,
    ]) {
      for (const [i, item] of layout.entries())
        expect(layout.slice(i + 1).some((p) => overlaps(p, item))).toBe(false)
    }
    const rewind = positionNodes(nodes.slice(0, 3), edges.slice(0, 2), direction, positions)
    expect(rewind.map((p) => p.id)).toEqual(['n1', 'n2', 'n3'])
  },
)

it('lays out deep traces without recursive stack usage', () => {
  const chain: TraceNode[] = Array.from({ length: 5000 }, (_, i) => ({
    id: String(i),
    kind: i ? 'feature' : 'root',
    created_seq: String(i + 1),
    parent_id: i ? String(i - 1) : undefined,
    label: 'n',
  }))
  const positions = positionNodes(chain, [])
  expect(positions.at(-1)!.position.x).toBeGreaterThan(positions.at(-2)!.position.x)
  expect(positions.every((p) => p.position.y === 0)).toBe(true)
})

function frames() {
  let callback: FrameRequestCallback | undefined
  vi.stubGlobal('requestAnimationFrame', (fn: FrameRequestCallback) => {
    callback = fn
    return 1
  })
  vi.stubGlobal('cancelAnimationFrame', () => {
    callback = undefined
  })
  const next = () => callback?.(0)
  let push!: (indices: number[]) => void
  let close!: () => void
  const input = new ReadableStream<Uint8Array>({
    start(controller) {
      push = (indices) =>
        indices.forEach((index) =>
          controller.enqueue(
            new TextEncoder().encode(
              'event: trace\nid: ' +
                events[index].seq +
                '\ndata: ' +
                JSON.stringify(events[index]) +
                '\n\n',
            ),
          ),
        )
      close = () => controller.close()
    },
  })
  return { next, push, close, input }
}
it('coalesces SSE chunks, bounds background-tab delay and drains EOF', async () => {
  vi.useFakeTimers()
  const { input, push, next, close } = frames()
  const batches: string[][] = []
  const done = readStream(
    input,
    (batch) => batches.push(batch.map((e) => e.seq)),
    new AbortController().signal,
  )
  push([0, 1, 2, 3])
  await vi.advanceTimersByTimeAsync(0)
  expect(batches).toEqual([])
  next()
  expect(batches).toEqual([['1', '2', '3', '4']])
  push([4, 5])
  await vi.advanceTimersByTimeAsync(82)
  expect(batches.at(-1)).toEqual(['5', '6'])
  push([6, 7, 8, 9])
  close()
  await done
  expect(batches.at(-1)).toEqual(['7', '8', '9', '10'])
  expect(vi.getTimerCount()).toBe(0)
})
it('delivers an isolated event immediately and coalesces the burst behind it', async () => {
  vi.useFakeTimers()
  const { input, push, next, close } = frames()
  const batches: string[][] = []
  const done = readStream(
    input,
    (batch) => batches.push(batch.map((e) => e.seq)),
    new AbortController().signal,
  )
  await vi.advanceTimersByTimeAsync(100)
  push([0, 1, 2])
  await vi.advanceTimersByTimeAsync(0)
  expect(batches).toEqual([['1']])
  next()
  expect(batches).toEqual([['1'], ['2', '3']])
  close()
  await done
  expect(vi.getTimerCount()).toBe(0)
})
it('cancels the reader on an async gap and retains the applied prefix', async () => {
  vi.useFakeTimers()
  const { input, push, next } = frames()
  const accepted: string[] = []
  const done = readStream(
    input,
    (batch) => contiguous('0', batch, (items) => accepted.push(...items.map((e) => e.seq))),
    new AbortController().signal,
  )
  push([0, 1, 3])
  await vi.advanceTimersByTimeAsync(0)
  next()
  await expect(done).rejects.toThrow('补读')
  expect(accepted).toEqual(['1', '2'])
  expect(vi.getTimerCount()).toBe(0)
})
