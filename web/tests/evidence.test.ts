import { it, expect } from 'vitest'
import { canFinish, existing, options, type Review } from '../src/evidence'
import { demoEvents, demoId } from '../src/protocol'
import { project } from '../src/projection'

it('preserves provenance, disallows not-run proof and exposes only a bound commit', () => {
  const graph = project(demoEvents)
  const entries = options(graph, demoId)
  expect(entries.map((o) => o.value.type)).toEqual(['test_output', 'experiment_text'])
  expect(entries[0].locked).toBe(true)
  expect(entries[0].value.text).toContain(demoId + ' · 事件 #8')
  expect(entries[1].value.text).toContain('事件 #10')
  const sha = 'a'.repeat(40)
  const live = options(
    {
      ...graph,
      import_job_id: '23',
      revision_sha: sha,
      checks: [{ ...graph.checks[0], result: 'failed' }],
    },
    demoId,
  )
  expect(live[2].value).toEqual({ type: 'commit_sha', commit_sha: sha })
  expect(live[0].value.text).toContain('上报失败')
})

it('keeps draft and submitted distinct, requires doing and a submitted record', () => {
  const review: Review = {
    task: { id: '1', project_id: '4', title: 'task', version: 2, status: 'doing' },
    evidence: [{ id: '29', status: 'draft', type: 'experiment_text', text: 'notes' }],
    audits: [],
  }
  expect(canFinish(review)).toBe(false)
  expect(existing(review, { ...review.evidence[0], status: 'submitted' })).toBeUndefined()
  review.evidence.push({ ...review.evidence[0], id: '30', status: 'submitted' })
  expect(canFinish(review)).toBe(true)
  expect(existing(review, { ...review.evidence[0], status: 'submitted' })?.id).toBe('30')
  review.task.status = 'done'
  expect(canFinish(review)).toBe(false)
})
