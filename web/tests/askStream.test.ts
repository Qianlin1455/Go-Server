import { expect, it, vi } from 'vitest'
import { Api, ApiError } from '../src/api'
import { askNode, readAnswer } from '../src/askStream'

const encoder = new TextEncoder()
const event = (kind: string, value: unknown) =>
  'event: ' + kind + '\r\ndata: ' + JSON.stringify(value) + '\r\n\r\n'
const delta = (text: string) => event('delta', { text })
const final = { code: 'SUCCESS', data: { answer: '甲🙂\n乙', citations: [] } }
const end = event('done', final)
const read = (
  raw: string,
  preview = (s: string) => {
    void s
  },
) =>
  readAnswer(
    new ReadableStream({
      start(ctrl) {
        // Split small frames at every byte, including inside UTF-8 codepoints.
        // The size-limit case only needs to straddle a few network chunks.
        const bytes = encoder.encode(raw)
        const chunk = bytes.length > 4096 ? 4096 : 1
        for (let i = 0; i < bytes.length; i += chunk) ctrl.enqueue(bytes.subarray(i, i + chunk))
        ctrl.close()
      },
    }),
    new AbortController().signal,
    preview,
  )

it('decodes split UTF-8 and publishes a preview before receiving final metadata', async () => {
  const seen: string[] = []
  const result = await read(': ping\r\n\r\n' + delta('甲🙂') + delta('\n乙') + end, (s) => seen.push(s))
  expect(seen).toEqual(['甲🙂', '甲🙂\n乙'])
  expect(result).toEqual(final)
})
it('does not treat a connection close or a truncated done as verified', async () => {
  await expect(read(delta('草稿'))).rejects.toMatchObject({ code: 'STREAM_INTERRUPTED' })
  await expect(read(delta('草稿') + end.trimEnd())).rejects.toMatchObject({ code: 'STREAM_INTERRUPTED' })
  await expect(
    read(delta('草稿') + event('error', { code: 'MODEL_INVALID_EVIDENCE', message: '无效引用' })),
  ).rejects.toMatchObject({ code: 'MODEL_INVALID_EVIDENCE' })
  await expect(read(event('delta', { text: {} }) + end)).rejects.toThrow()
  await expect(read(event('delta', { text: 'X'.repeat(65537) }) + end)).rejects.toThrow()
  await expect(
    read(event('done', { code: 'INSUFFICIENT_EVIDENCE', data: { citations: [] } })),
  ).resolves.toMatchObject({ code: 'INSUFFICIENT_EVIDENCE' })
})
it('cancels a blocked read on user stop and closes the stream on done', async () => {
  const cancel = vi.fn()
  const abort = new AbortController()
  const active = readAnswer(new ReadableStream({ cancel }), abort.signal, () => {})
  abort.abort()
  await expect(active).rejects.toMatchObject({ name: 'AbortError' })
  expect(cancel).toHaveBeenCalledOnce()
  await readAnswer(
    new ReadableStream({ start: (c) => c.enqueue(encoder.encode(end)), cancel }),
    new AbortController().signal,
    () => {},
  )
  expect(cancel).toHaveBeenCalledTimes(2)
})
it('expires the in-memory session if the token runs out after the first frame', async () => {
  const expire = vi.fn()
  const api = new Api('temporary', expire)
  const response = new Response(delta('未完成') + event('error', { code: 'INVALID_TOKEN' }), {
    headers: { 'Content-Type': 'text/event-stream' },
  })
  vi.spyOn(api, 'request').mockResolvedValue(response)
  await expect(askNode(api, '/n', 'why', new AbortController().signal, () => {})).rejects.toMatchObject({
    code: 'INVALID_TOKEN',
  })
  expect(expire).toHaveBeenCalledOnce()
})
it('only negotiates a legacy server when its route is missing; never resends ambiguous failures', async () => {
  for (const err of [
    new ApiError(404, 'NOT_FOUND'),
    new TypeError('reset'),
    new ApiError(502, 'MODEL_UPSTREAM_ERROR'),
  ]) {
    const api = new Api()
    vi.spyOn(api, 'request').mockRejectedValue(err)
    const fallback = vi.spyOn(api, 'json')
    await expect(askNode(api, '/n', 'what', new AbortController().signal, () => {})).rejects.toBe(err)
    expect(fallback).not.toHaveBeenCalled()
  }
  const api = new Api()
  vi.spyOn(api, 'request').mockRejectedValue(new ApiError(404, ''))
  const fallback = vi.spyOn(api, 'json').mockResolvedValue(final)
  await expect(askNode(api, '/n', 'what', new AbortController().signal, () => {})).resolves.toEqual(
    final,
  )
  expect(fallback).toHaveBeenCalledOnce()
})
