import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { gridLayout, positionNodes, type Placement, type LayoutRequest, type Direction } from './layout'
import type { View } from './projection'
import type { TraceNode, TraceEdge } from './protocol'

function workerLayout(publish: (positions: Placement[]) => void) {
  let worker: Worker | undefined
  let running: LayoutRequest | undefined
  let queued: LayoutRequest | undefined
  let fallback = false
  function fail() {
    fallback = true
    const input = queued ?? running
    worker?.terminate()
    worker = undefined
    queued = running = undefined
    if (input) publish(gridLayout(input))
  }
  function send(input: LayoutRequest) {
    if (fallback) {
      publish(gridLayout(input))
      return
    }
    if (running) {
      queued = input
      return
    }
    running = input
    try {
      if (!worker) {
        worker = new Worker(new URL('./layout.worker.ts', import.meta.url), { type: 'module' })
        worker.onmessage = ({ data }: MessageEvent<Placement[]>) => {
          running = undefined
          publish(data)
          if (queued) {
            const latest = queued
            queued = undefined
            send(latest)
          }
        }
        worker.onerror = fail
        worker.onmessageerror = fail
      }
      worker.postMessage(input)
    } catch {
      fail()
    }
  }
  return {
    send,
    close() {
      worker?.terminate()
      queued = running = undefined
      worker = undefined
    },
  }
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
  const [calls, setCalls] = useState<Placement[]>([])
  const planner = useMemo(() => workerLayout(setCalls), [])
  useEffect(() => () => planner.close(), [planner])
  useEffect(() => {
    if (view === 'calls' && nodes.length)
      planner.send({
        nodes: nodes.map(({ id, created_seq, kind }) => ({ id, created_seq, kind })),
        edges: edges.map(({ from, to, source_seq }) => ({ from, to, source_seq })),
        direction,
      })
  }, [planner, structure, view, direction])
  return view === 'tree' ? tree : calls
}
