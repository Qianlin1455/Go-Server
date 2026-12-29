import { createParser } from 'eventsource-parser'
import { Api, ApiError, parseJSON, type Result } from './api'

export interface Answer {
  answer: string
  import_job_id: string
  revision_sha: string
  citations: {
    path: string
    line_start: number
    line_end: number
    evidence_id: string
    revision_sha: string
    content_sha256: string
  }[]
}

const interrupted = () =>
  new ApiError(502, 'STREAM_INTERRUPTED', '回答未完整送达，未保留未经核对的内容。')

// Only the final event may contain references. Deltas are a temporary preview
// and must never be used for citations, task evidence or conversation history.
export async function readAnswer(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
  preview: (text: string) => void,
): Promise<Result<Answer>> {
  const reader = body.getReader()
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let result: Result<Answer> | undefined
  let size = 0
  let text = ''
  const parser = createParser({
    maxBufferSize: 128 * 1024,
    onEvent(event) {
      if (result) throw interrupted()
      if (event.event === 'delta') {
        const delta = JSON.parse(event.data)
        if (typeof delta?.text !== 'string') throw interrupted()
        text += delta.text
        if (text.length > 64 * 1024) throw interrupted()
        preview(text)
      } else if (event.event === 'error') {
        const err = JSON.parse(event.data)
        throw new ApiError(502, err.code, err.message || '模型未能完成回答，请稍后重试。')
      } else if (event.event === 'done') {
        const final = parseJSON<Result<Answer>>(event.data)
        if (final?.code !== 'SUCCESS' && final?.code !== 'INSUFFICIENT_EVIDENCE') throw interrupted()
        if (final.code === 'SUCCESS' && !final.data?.answer?.trim()) throw interrupted()
        result = final
      }
    },
  })
  const stop = () => {
    void reader.cancel().catch(() => {})
  }
  signal.addEventListener('abort', stop, { once: true })
  try {
    signal.throwIfAborted()
    while (!result) {
      const { done, value } = await reader.read()
      signal.throwIfAborted()
      if (done) throw interrupted()
      size += value.byteLength
      if (size > 4 << 20) throw interrupted()
      parser.feed(decoder.decode(value, { stream: true }))
    }
    return result
  } catch (err) {
    signal.throwIfAborted()
    if (err instanceof ApiError) throw err
    throw interrupted()
  } finally {
    signal.removeEventListener('abort', stop)
    await reader.cancel().catch(() => {})
  }
}

export async function askNode(
  api: Api,
  endpoint: string,
  question: string,
  signal: AbortSignal,
  preview: (text: string) => void,
) {
  const scope = AbortSignal.any([signal, AbortSignal.timeout(95_000)])
  let response: Response
  try {
    response = await api.request(endpoint + '/ask/stream', scope, { question }, 'POST', true)
  } catch (err) {
    // A legacy Gin server returns a bare 404/405 for an unregistered route.
    // Never replay a question after the upstream might have received it.
    if (err instanceof ApiError && !err.code && (err.status === 404 || err.status === 405))
      return api.json<Answer>(endpoint + '/ask', scope, { question })
    throw err
  }
  if (
    !/^text\/event-stream(?:\s*;|$)/i.test(response.headers.get('Content-Type') || '') ||
    !response.body
  ) {
    await response.body?.cancel().catch(() => {})
    throw interrupted()
  }
  try {
    return await readAnswer(response.body, scope, preview)
  } catch (err) {
    // Expiry after the first frame is reported inside HTTP 200.
    if (err instanceof ApiError && err.code === 'INVALID_TOKEN') api.expire()
    throw err
  }
}
