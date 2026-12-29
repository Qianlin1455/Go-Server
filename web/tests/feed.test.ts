import { afterEach, expect, it, vi } from 'vitest'
import { Api, parseJSON } from '../src/api'
import { contiguous, readStream, watchSession, type Snapshot } from '../src/feed'
import { project } from '../src/projection'
import { demoEvents as events } from '../src/protocol'

const frame = (index: number) =>
  'event: trace\r\nid: ' + events[index].seq + '\r\ndata: ' + JSON.stringify(events[index]) + '\r\n\r\n'
const ok = (data: unknown) => Response.json({ code: 'SUCCESS', data })
const page = (start: number, end: number) =>
  ok({ events: events.slice(start, end), last_seq: '10', status: 'completed', has_more: end < 10 })
afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

it('preserves legacy uint64 identifiers, sequences and numbers for versions', () => {
  expect(
    parseJSON('{"id":18446744073709551615,"task_id":2,"seq":"9007199254740993","version":5}'),
  ).toEqual({
    id: '18446744073709551615',
    task_id: '2',
    seq: '9007199254740993',
    version: 5,
  })
})
it('decodes heartbeats, split multibyte UTF-8, combined frames and truncated EOF', async () => {
  const bytes = new TextEncoder().encode(
    ': heartbeat\r\n\r\n' + frame(0) + frame(1) + frame(2) + 'event: trace\ndata: {',
  )
  const split = bytes.findIndex((value) => value > 127) + 1
  const input = new ReadableStream({
    start(c) {
      c.enqueue(bytes.slice(0, split))
      c.enqueue(bytes.slice(split))
      c.close()
    },
  })
  const received: unknown[] = []
  await readStream(input, (batch) => received.push(...batch), new AbortController().signal)
  expect(received).toEqual(events.slice(0, 3))
})
it('commits only through the last contiguous cursor even with retries', () => {
  const accepted: string[] = []
  expect(() =>
    contiguous('4', [events[3], events[4], events[4], events[7]], (batch) =>
      accepted.push(...batch.map((e) => e.seq)),
    ),
  ).toThrow()
  expect(accepted).toEqual(['5'])
})
it('preloads history independently and fills a gap by polling after stream disablement', async () => {
  vi.useFakeTimers()
  const starts: string[] = []
  let pollCount = 0
  let gap = false
  const fetcher = vi.fn(async (url: string, init: RequestInit) => {
    expect(new Headers(init.headers).get('Authorization')).toBe('Bearer abc')
    expect(url).not.toContain('abc')
    if (url.endsWith('/graph')) return ok(project(events.slice(0, 4)))
    if (url.includes('/stream')) return new Response(null, { status: 404 })
    const after = new URL(url, 'http://test').searchParams.get('after_seq')!
    starts.push(after)
    if (after === '0') return page(0, 2)
    if (after === '2') return page(2, 5)
    if (after === '4') {
      pollCount++
      return ok({ events: [events[4], events[6]], has_more: true, last_seq: '10' })
    }
    if (after === '5' && !gap) {
      gap = true
      throw new Error('offline')
    }
    if (after === '5') return page(4, 7)
    if (after === '7') return page(7, 10)
    throw new Error('unexpected request')
  })
  vi.stubGlobal('fetch', fetcher)
  const states: Snapshot[] = []
  const done = watchSession(new Api('abc'), '/scope', new AbortController().signal, (state) => {
    if (state) states.push(state)
  })
  await vi.advanceTimersByTimeAsync(4300)
  await done
  expect(pollCount).toBe(1)
  expect(starts.filter((s) => s === '5')).toHaveLength(2)
  expect(starts.at(-1)).toBe('7')
  expect(states.some((state) => state.connection === '正在重连')).toBe(true)
  expect(states.at(-1)).toMatchObject({ graph: project(events), events, connection: '同步完成' })
})
it('reconnects with only the last applied sequence after a service restart, then releases the stream', async () => {
  vi.useFakeTimers()
  const starts: string[] = []
  let inFlight = 0
  vi.stubGlobal('fetch', async (url: string) => {
    if (url.endsWith('/graph')) return ok(project(events.slice(0, 5)))
    if (url.includes('/events')) return page(0, 5)
    starts.push(url.split('=').at(-1)!)
    const body = starts.length === 1 ? frame(5) + frame(6) : frame(6) + frame(7) + frame(8) + frame(9)
    inFlight++
    expect(inFlight).toBe(1)
    return new Response(
      new ReadableStream({
        start(c) {
          c.enqueue(new TextEncoder().encode(body))
          c.close()
          inFlight--
        },
      }),
      { headers: { 'Content-Type': 'text/event-stream' } },
    )
  })
  const states: Snapshot[] = []
  const done = watchSession(new Api('abc'), '/scope', new AbortController().signal, (state) => {
    if (state) states.push(state)
  })
  await vi.advanceTimersByTimeAsync(1000)
  await done
  expect(starts).toEqual(['5', '7'])
  expect(states.at(-1)?.graph).toEqual(project(events))
  expect(states.at(-1)?.events).toEqual(events)
})
it('ignores a late successful reply after switching sessions', async () => {
  let reply!: (response: Response) => void
  const pending = new Promise<Response>((resolve) => {
    reply = resolve
  })
  vi.stubGlobal('fetch', () => pending)
  const abort = new AbortController()
  const publish = vi.fn()
  const old = watchSession(new Api('abc'), '/old', abort.signal, publish)
  abort.abort()
  reply(ok(project(events)))
  await old
  expect(publish).not.toHaveBeenCalled()
})
it('cancels stale subscriptions before switching to the single polling loop', async () => {
  vi.useFakeTimers()
  let active = 0
  let subscriptions = 0
  let overlap = false
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (url.endsWith('/graph')) return ok(project(events.slice(0, 5)))
    if (url.includes('after_seq=0')) return page(0, 5)
    if (active) overlap = true
    if (url.includes('/stream')) {
      subscriptions++
      active++
      const body = new ReadableStream({
        start(c) {
          init.signal!.addEventListener(
            'abort',
            () => {
              active--
              c.error(new Error('timed out'))
            },
            { once: true },
          )
        },
      })
      return new Response(body, { headers: { 'Content-Type': 'text/event-stream' } })
    }
    return page(5, 10)
  })
  const states: Snapshot[] = []
  const done = watchSession(new Api('abc'), '/scope', new AbortController().signal, (state) => {
    if (state) states.push(state)
  })
  await vi.advanceTimersByTimeAsync(110000)
  await done
  expect(overlap).toBe(false)
  expect(active).toBe(0)
  expect(subscriptions).toBe(3)
  expect(states.at(-1)?.graph).toEqual(project(events))
})
it('clears the graph when history access is denied', async () => {
  vi.stubGlobal('fetch', async (url: string) =>
    url.endsWith('/graph') ? ok(project(events)) : new Response(null, { status: 404 }),
  )
  const publish = vi.fn()
  await watchSession(new Api('abc'), '/scope', new AbortController().signal, publish)
  await vi.waitFor(() =>
    expect(publish).toHaveBeenLastCalledWith(null, expect.stringContaining('无访问权限')),
  )
})
