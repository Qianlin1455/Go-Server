import { afterEach, expect, it, vi } from 'vitest'
import { Api, ApiError } from '../src/api'
import { importSender, parseRepository, pendingImport, watchPage } from '../src/Repositories'
import type { createImport } from '../src/workspace'

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

it('accepts GitHub root URLs, HTTPS clone URLs and the owner/repo shorthand', () => {
  const expected = { owner: 'Go-Team', repo: 'api.v2_demo' }
  for (const text of [
    ' Go-Team/api.v2_demo ',
    'github.com/Go-Team/api.v2_demo',
    'https://github.com/Go-Team/api.v2_demo/',
    'https://GitHub.com/Go-Team/api.v2_demo.git',
  ])
    expect(parseRepository(text)).toEqual(expected)
  const owner = 'A'.repeat(39),
    repo = 'B'.repeat(100)
  expect(parseRepository(owner + '/' + repo + '.git')).toEqual({ owner, repo })
})

it('does not send credentials, non-GitHub hosts, paths, invalid names or oversized fields', () => {
  for (const text of [
    '',
    'https://example.com/go/code',
    'https://github.com.evil.invalid/go/code',
    'https://token@github.com/go/code',
    'https://github.com/go/code?token=secret',
    'https://github.com/go/code/tree/main',
    'https://github.com/go/code#readme',
    'https://github.com/go/%2e%2e',
    'go/../code',
    'go/.',
    'go/..',
    'go/.git',
    'go//repo',
    'invalid-/code',
    '-invalid/code',
    'foo_bar/repo',
    'go/re po',
    'a'.repeat(40) + '/code',
    'go/' + 'x'.repeat(101),
  ])
    expect(parseRepository(text)).toBeUndefined()
})

it('polls only jobs which have not reached a terminal status', () => {
  expect(pendingImport({ status: 'queued' })).toBe(true)
  expect(pendingImport({ status: 'running' })).toBe(true)
  expect(pendingImport({ status: 'failed' })).toBe(false)
  expect(pendingImport({ status: 'succeeded' })).toBe(false)
})

const receipt = { job_id: '42', status: 'queued' as const, revision_sha: 'a'.repeat(40) }
it('reuses an unresolved import key after timeouts and isolates other repository submissions', async () => {
  const submit = vi
    .fn<typeof createImport>()
    .mockRejectedValueOnce(new DOMException('Timeout', 'TimeoutError'))
    .mockResolvedValueOnce(receipt)
    .mockRejectedValueOnce(new ApiError(504, 'DEADLINE_EXCEEDED'))
    .mockResolvedValue(receipt)
  const api = new Api()
  const send = importSender(api, '17', submit)
  const signal = new AbortController().signal
  await expect(send('9', signal)).rejects.toThrow()
  await send('10', signal)
  await expect(send('9', signal)).rejects.toThrow()
  await expect(send('9', signal)).resolves.toEqual(receipt)
  await send('9', signal)
  const keys = submit.mock.calls.map((call) => call[3])
  expect(keys[0]).toMatch(/^[a-zA-Z0-9._:-]{1,128}$/)
  expect(keys[1]).not.toBe(keys[0])
  expect(keys[2]).toBe(keys[0])
  expect(keys[3]).toBe(keys[0])
  expect(keys[4]).not.toBe(keys[0])
  expect(submit).toHaveBeenCalledWith(api, '17', '9', keys[0], signal)
})

it('starts a fresh request after a definitive rejection or a failed job receipt', async () => {
  const submit = vi
    .fn<typeof createImport>()
    .mockRejectedValueOnce(new ApiError(409, 'PROJECT_ARCHIVED'))
    .mockResolvedValue({ ...receipt, status: 'failed' })
  const send = importSender(new Api(), '17', submit)
  const signal = new AbortController().signal
  await expect(send('9', signal)).rejects.toThrow()
  await send('9', signal)
  await send('9', signal)
  expect(new Set(submit.mock.calls.map((call) => call[3])).size).toBe(3)
})
const page = (status: string) => ({
  code: 'SUCCESS',
  data: { items: [{ status }], page: 1, page_size: 10, total: 1 },
})

it('retains the last import while offline, then stops polling on a successful receipt', async () => {
  vi.useFakeTimers()
  const api = new Api()
  const read = vi
    .spyOn(api, 'json')
    .mockResolvedValueOnce(page('queued'))
    .mockRejectedValueOnce(new TypeError('offline'))
    .mockResolvedValueOnce(page('running'))
    .mockResolvedValueOnce(page('succeeded'))
  const publish = vi.fn()
  const path = '/projects/12/imports?page=1&page_size=10'
  const stop = watchPage(api, path, publish, pendingImport)
  await vi.advanceTimersByTimeAsync(2500)
  expect(publish).toHaveBeenLastCalledWith({
    path,
    page: page('queued').data,
    error: expect.any(String),
  })
  await vi.advanceTimersByTimeAsync(5999)
  expect(read).toHaveBeenCalledTimes(2)
  await vi.advanceTimersByTimeAsync(2501)
  expect(publish).toHaveBeenLastCalledWith({ path, page: page('succeeded').data })
  expect(vi.getTimerCount()).toBe(0)
  stop()
})

it('cancels the prior page while loading and discards denied resources', async () => {
  vi.useFakeTimers()
  const api = new Api()
  const read = vi
    .spyOn(api, 'json')
    .mockResolvedValueOnce(page('running'))
    .mockResolvedValueOnce(page('queued'))
    .mockRejectedValueOnce(new ApiError(403, 'FORBIDDEN'))
  const publish = vi.fn()
  const stop = watchPage(api, '/previous', publish, pendingImport)
  stop()
  await vi.advanceTimersByTimeAsync(0)
  expect(read.mock.calls[0][1].aborted).toBe(true)
  expect(publish).not.toHaveBeenCalled()
  const close = watchPage(api, '/current', publish, pendingImport)
  await vi.advanceTimersByTimeAsync(2500)
  expect(publish).toHaveBeenLastCalledWith({
    path: '/current',
    page: undefined,
    error: expect.any(String),
  })
  expect(vi.getTimerCount()).toBe(0)
  close()
})
