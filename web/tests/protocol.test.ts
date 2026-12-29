import { expect, it } from 'vitest'
import { demoEvents, demoId } from '../src/protocol'
import fixture from '../../docs/Go-Server-v2.0-trace-demo.json'

it('numbers only the supplied events, leaving the reference SHA unbound', () => {
  expect(demoEvents).toHaveLength(fixture.expected.last_seq)
  expect(demoEvents.map((e) => e.seq)).toEqual(['1', '2', '3', '4', '5', '6', '7', '8', '9', '10'])
  expect(demoEvents[6]).toMatchObject({ type: 'edge.added', payload: { location_id: 'handler-file' } })
  expect(demoEvents[0].payload).not.toHaveProperty('import_job_id')
  expect(demoId).toBe(fixture.session_id)
})
