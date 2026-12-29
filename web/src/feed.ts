import { createParser } from 'eventsource-parser'
import { Api, ApiError, parseJSON } from './api'
import { project, sequence } from './projection'
import type { Graph, EventPage, TraceEvent } from './protocol'

export type Connection = '离线示例' | '正在同步' | '实时连接' | '轮询中' | '正在重连' | '同步完成'
export interface Snapshot {
  graph: Graph
  events: TraceEvent[]
  connection: Connection
  historyError?: string
}
type Publish = (snapshot: Snapshot | null, error?: string) => void

function delay(signal: AbortSignal, ms = 2000) {
  return new Promise<void>((resolve, reject) => {
    signal.throwIfAborted()
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', cancel)
      resolve()
    }, ms)
    function cancel() {
      clearTimeout(timer)
      reject(signal.reason)
    }
    signal.addEventListener('abort', cancel, { once: true })
  })
}

// Apply complete SSE blocks only. Streaming decoding preserves split UTF-8 characters.
// Cancelling the reader on parse or sequence errors closes the old request before fallback.
export async function readStream(
  body: ReadableStream<Uint8Array>,
  accept: (items: TraceEvent[]) => void,
  signal: AbortSignal,
  heartbeat = () => {},
) {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  const events: TraceEvent[] = []
  const parser = createParser({
    onEvent(message) {
      if (message.event !== 'trace') return
      const event = parseJSON<TraceEvent>(message.data)
      if (message.id !== event.seq) throw new Error('事件 ID 与序号不符')
      events.push(event)
    },
    maxBufferSize: 256 * 1024,
  })
  try {
    while (true) {
      const { value, done } = await reader.read()
      signal.throwIfAborted()
      if (done) return
      heartbeat()
      parser.feed(decoder.decode(value, { stream: true }))
      if (events.length) accept(events.splice(0))
    }
  } finally {
    await reader.cancel().catch(() => {})
  }
}

// Commit the longest contiguous prefix before retrying a gap. Never jump to last_seq.
export function contiguous(after: string, items: TraceEvent[], commit: (batch: TraceEvent[]) => void) {
  let cursor = sequence(after)
  const batch: TraceEvent[] = []
  for (const event of items) {
    const next = sequence(event.seq)
    if (next <= cursor) continue
    if (next !== cursor + 1n) {
      if (batch.length) commit(batch)
      throw new Error('需要补读事件')
    }
    batch.push(event)
    cursor = next
  }
  if (batch.length) commit(batch)
}

const denied = (err: unknown) => err instanceof ApiError && [401, 403, 404].includes(err.status)

export async function watchSession(api: Api, path: string, outer: AbortSignal, publish: Publish) {
  const stop = new AbortController()
  const signal = AbortSignal.any([outer, stop.signal])
  let graph: Graph | undefined
  let connection: Connection = '正在同步'
  let historyError: string | undefined
  let events: TraceEvent[] = []
  let pending: TraceEvent[] = []
  let historyReady = false
  const emit = () => {
    if (graph && !signal.aborted) publish({ graph, events, connection, historyError })
  }
  function revoke() {
    if (!signal.aborted) publish(null, '执行不存在或无访问权限，请选择其他执行。')
    stop.abort()
  }
  async function page(after: string) {
    return (await api.json<EventPage>(path + '/events?after_seq=' + after + '&limit=200', signal)).data
  }
  function advance(items: TraceEvent[]) {
    if (!graph) return
    contiguous(graph.as_of_seq, items, (batch) => {
      graph = project(batch, graph)
      if (historyReady) events = events.concat(batch)
      else pending.push(...batch)
      emit()
    })
  }
  async function preload(to: string) {
    const history: TraceEvent[] = []
    while (!signal.aborted && BigInt(history.length) < sequence(to)) {
      try {
        const before = history.length
        const result = await page(String(before))
        contiguous(
          String(before),
          result.events.filter((e) => sequence(e.seq) <= sequence(to)),
          (batch) => history.push(...batch),
        )
        if (history.length === before) throw new Error('历史页缺少记录')
      } catch (err) {
        if (signal.aborted) return
        if (denied(err)) return revoke()
        historyError = '历史读取中断，正在重试'
        emit()
        await delay(signal).catch(() => {})
      }
    }
    events = history.concat(pending)
    pending = []
    historyReady = true
    historyError = undefined
    emit()
  }
  while (!signal.aborted) {
    try {
      graph = (await api.json<Graph>(path + '/graph', signal)).data
      sequence(graph.as_of_seq)
      break
    } catch (err) {
      if (signal.aborted) return
      if (denied(err)) return revoke()
      publish(null, '暂时无法读取执行图，正在重试…')
      await delay(signal).catch(() => {})
    }
  }
  if (signal.aborted || !graph) return
  connection = graph.status === 'running' ? '正在同步' : '同步完成'
  emit()
  void preload(graph.as_of_seq)
  let failures = 0
  async function consume(after: string) {
    // Includes the handshake. Ten-second heartbeat comments also reset the deadline.
    const idle = new AbortController()
    const subscription = AbortSignal.any([signal, idle.signal])
    let timer: ReturnType<typeof setTimeout>
    function heartbeat() {
      clearTimeout(timer)
      timer = setTimeout(() => idle.abort(), 35000)
    }
    heartbeat()
    try {
      const response = await api.request(
        path + '/stream?after_seq=' + after,
        subscription,
        undefined,
        'GET',
        true,
      )
      if (response.status === 204) {
        failures = 3
        return
      }
      if (!response.body || !response.headers.get('content-type')?.includes('text/event-stream'))
        throw new Error('流不可用')
      connection = '实时连接'
      emit()
      await readStream(
        response.body,
        (items) => {
          const previous = graph?.as_of_seq
          advance(items)
          if (previous !== graph?.as_of_seq) failures = 0
        },
        subscription,
        heartbeat,
      )
      if (graph?.status === 'running') throw new Error('流已中断')
    } finally {
      clearTimeout(timer!)
      idle.abort()
    }
  }
  while (!signal.aborted && graph.status === 'running') {
    try {
      if (failures < 3) {
        await consume(graph.as_of_seq)
      } else {
        const after = graph.as_of_seq
        const result = await page(after)
        connection = '轮询中'
        advance(result.events)
        emit()
        if (result.has_more || sequence(result.last_seq) > sequence(graph.as_of_seq)) {
          if (graph.as_of_seq === after) throw new Error('增量未推进')
          continue
        }
        if (graph.status === 'running') await delay(signal)
      }
    } catch (err) {
      if (signal.aborted) return
      // A missing stream route may mean SSE was disabled. Verify access via the events route.
      if (failures < 3 && err instanceof ApiError && err.status === 404) {
        failures = 3
        continue
      }
      if (denied(err)) return revoke()
      failures++
      connection = '正在重连'
      emit()
      await delay(signal, failures < 3 ? 800 : 2000).catch(() => {})
    }
  }
  connection = '同步完成'
  emit()
}
