import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { positionNodes, type Placement, type LayoutRequest, type Direction } from './layout'
import type { CallLayout } from './callLayout'
import type { View } from './projection'
import type { TraceNode, TraceEdge } from './protocol'

// At most one in flight and the latest pending snapshot. The fallback uses
// exactly the same directional layout, including parallel edges and cycles.
function workerLayout(publish: (result: CallLayout | null) => void) {
  let worker: Worker | undefined
  let running: LayoutRequest | undefined
  let queued: LayoutRequest | undefined
  let fallback = false
  function finish(result: CallLayout | null) {
    running = undefined
    if (result || !queued) publish(result)
    if (queued) {
      const latest = queued
      queued = undefined
      send(latest)
    }
  }
  async function local(input: LayoutRequest) {
    try {
      const { layoutCalls } = await import('./callLayout')
      if (running === input) finish(layoutCalls(input))
    } catch {
      if (running === input) finish(null)
    }
  }
  function fail() {
    fallback = true
    const input = queued ?? running
    close()
    if (input) send(input)
  }
  function send(input: LayoutRequest) {
    if (running) {
      queued = input
      return
    }
    running = input
    if (fallback) {
      void local(input)
      return
    }
    try {
      if (!worker) {
        const active = new Worker(new URL('./callWorker.ts', import.meta.url), { type: 'module' })
        worker = active
        active.onmessage = ({ data }: MessageEvent<CallLayout>) => {
          if (worker === active) finish(data)
        }
        active.onerror = (event) => {
          event.preventDefault()
          if (worker === active) fail()
        }
        active.onmessageerror = () => {
          if (worker === active) fail()
        }
      }
      worker.postMessage(input)
    } catch {
      fail()
    }
  }
  function close() {
    worker?.terminate()
    queued = running = undefined
    worker = undefined
  }
  return { send, close }
}

// A graph view is scoped to one session, orientation and relationship type.
// IDs and endpoints are immutable for a given event sequence.
export function usePositions(
  nodes: TraceNode[],
  edges: TraceEdge[],
  view: View,
  direction: Direction,
  collapsed: ReadonlySet<string>,
) {
  const structure = useMemo(
    () => nodes.map((n) => n.created_seq).join(',') + '|' + edges.map((e) => e.source_seq).join(','),
    [nodes, edges],
  )
  const previous = useRef<
    | {
        direction: Direction
        collapsed: ReadonlySet<string>
        tree: Placement[]
      }
    | undefined
  >(undefined)
  const tree = useMemo(() => {
    if (view !== 'tree') return []
    const saved = previous.current
    const known = saved?.direction === direction && saved.collapsed === collapsed ? saved.tree : []
    // Keep the longest layout already seen while scrubbing an immutable event log.
    // This is only geometry. The current prefix still decides which cards exist.
    if (nodes.length <= known.length && nodes.every((n, i) => known[i].id === 'n' + n.created_seq))
      return known
    return positionNodes(nodes, edges, direction, known)
  }, [view, direction, structure, collapsed])
  useLayoutEffect(() => {
    previous.current = { tree, direction, collapsed }
  }, [tree, direction, collapsed])
  const [calls, setCalls] = useState<CallLayout | null>()
  const planner = useMemo(() => workerLayout(setCalls), [])
  useEffect(() => () => planner.close(), [planner])
  useEffect(() => {
    if (view !== 'calls' || !nodes.length) return
    // Keep labels, user-defined identifiers and source paths out of the worker.
    const ids = new Map(nodes.map((n) => [n.id, 'n' + n.created_seq]))
    planner.send({
      nodes: nodes.map(({ id, created_seq, kind }) => ({ id: ids.get(id)!, created_seq, kind })),
      edges: edges.map(({ from, to, source_seq }) => ({
        from: ids.get(from)!,
        to: ids.get(to)!,
        source_seq,
      })),
      direction,
    })
  }, [planner, structure, view, direction])
  return {
    placements: view === 'tree' ? tree : calls?.placements,
    paths: calls?.paths,
    failed: view === 'calls' && calls === null,
  }
}
