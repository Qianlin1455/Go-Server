import { describe, expect, it, vi } from 'vitest'
import { Api, ApiError, parseJSON } from '../src/api'
import { agentPrompt } from '../src/AgentGuide'
import {
  createImport,
  idNumber,
  parseRoute,
  prepareStart,
  route,
  startExecution,
} from '../src/workspace'
import { project } from '../src/projection'
import { demoEvents, demoId } from '../src/protocol'

describe('project routes', () => {
  it('only loads a fixture at the explicit demo address', () => {
    for (const hash of ['', '#/', '#/projects/', '#/projects/0', '#/anything']) {
      expect(parseRoute(hash)).toMatchObject({ sid: '', section: 'overview' })
    }
    expect(parseRoute('#/demo')).toBeNull()
    expect(parseRoute(route('24', demoId))).toMatchObject({ project: '24', sid: demoId })
    expect(parseRoute(route('24', 'sessions?task_id=19'))).toMatchObject({
      project: '24',
      task: '19',
      section: 'sessions',
    })
    expect(parseRoute(route('24', 'new'))).toMatchObject({ project: '24', intent: 'execution' })
  })
})

describe('project writes', () => {
  it('respects the protocol and counts Unicode code points instead of UTF-16 units', () => {
    const title = '🌊'.repeat(200)
    const request = prepareStart('22', { title: ' ' + title + ' ', agent: ' Codex ' })
    expect(request.event.payload).toEqual({ agent: 'Codex', title })
    expect(request.path).toBe('/projects/22/trace-sessions/' + request.sid)
    expect(request.event.operation_id).not.toBe(request.sid)
    for (const value of ['', '    ', title + 'a'])
      expect(() => prepareStart('22', { title: value, agent: 'a' })).toThrow(ApiError)
    expect(() => prepareStart('22', { title: 'a', agent: '  ' })).toThrow(ApiError)
  })
  it('round-trips numeric v1 IDs up to the uint64 limit or fails closed', () => {
    const max = '18446744073709551615'
    expect(parseJSON<{ id: string }>('{"id":' + max + '}').id).toBe(max)
    if ('rawJSON' in JSON) expect(JSON.stringify({ id: idNumber(max) })).toBe('{"id":' + max + '}')
    else expect(() => idNumber(max)).toThrow(ApiError)
    for (const id of ['-1', '0', '01', '1.2', '1e3', '1,2', '18446744073709551616'])
      expect(() => idNumber(id)).toThrow(ApiError)
  })
  it('retries the same operation on the same session after an ambiguous network failure', async () => {
    const api = new Api()
    const send = vi
      .spyOn(api, 'json')
      .mockRejectedValueOnce(new Error('lost response'))
      .mockResolvedValueOnce({ code: 'SUCCESS', data: { seq: '1', duplicate: true, status: 'running' } })
    const request = prepareStart('13', { agent: 'Test', title: '我的根节点', task: '88', job: '127' })
    const signal = new AbortController().signal
    await expect(startExecution(api, request, signal)).rejects.toThrow()
    expect(await startExecution(api, request, signal)).toBe(request.sid)
    expect(send.mock.calls[0]).toEqual(send.mock.calls[1])
    expect(request.event.payload).toEqual({
      agent: 'Test',
      title: '我的根节点',
      task_id: 88,
      import_job_id: 127,
    })
    expect(send.mock.calls[0][3]).toBe('PUT')
  })
  it('uses the same bearer and a separate import key without including either in the URL', async () => {
    const api = new Api('test-only')
    const send = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response('{"code":"SUCCESS","data":{"job_id":2}}'))
    try {
      const result = await createImport(api, '5', '11', 'test-key', new AbortController().signal)
      const [path, options] = send.mock.calls[0]
      expect(path).toBe('/api/v1/projects/5/imports')
      expect(new Headers(options?.headers).get('Idempotency-Key')).toBe('test-key')
      expect(new Headers(options?.headers).get('Authorization')).toBe('Bearer test-only')
      expect(options?.body).toBe('{"repository_id":11}')
      expect(result.job_id).toBe('2')
    } finally {
      send.mockRestore()
    }
  })
  it('never offers to append to a completed or offline example', () => {
    const context = { api: new Api('fake-credential'), project: '12', sid: demoId, path: '/path' }
    expect(agentPrompt(context)).toBe('')
    const running = agentPrompt(context, project(demoEvents.slice(0, 1)))
    expect(running).toContain('session_id=' + demoId)
    expect(running).toContain('不要调用 trace_start')
    expect(running).toContain('parent_id=root')
    expect(running).not.toContain('fake-credential')
    expect(agentPrompt(context, project(demoEvents))).not.toContain(demoId)
    expect(agentPrompt({ ...context, api: undefined }, project(demoEvents.slice(0, 1)))).not.toContain(
      demoId,
    )
  })
})
