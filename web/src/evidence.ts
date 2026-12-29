import type { Graph } from './protocol'

export interface Evidence {
  type: 'test_output' | 'experiment_text' | 'commit_sha'
  status: 'draft' | 'submitted'
  text?: string
  commit_sha?: string
}
export type TaskStatus = 'todo' | 'doing' | 'done'
export interface Review {
  task: { id: string; project_id: string; title: string; status: TaskStatus; version: number }
  evidence: (Evidence & { id: string })[]
  audits: {
    id: string
    from_status: TaskStatus
    to_status: TaskStatus
    from_version: number
    to_version: number
  }[]
}
export interface Option {
  seq: string
  name: string
  note: string
  value: Omit<Evidence, 'status'>
  locked?: boolean
}
export const evidenceTypes = {
  test_output: '测试摘要',
  experiment_text: '实验记录',
  commit_sha: '提交 SHA',
}
export const taskStates = { todo: '待处理', doing: '进行中', done: '已完成' }
export function options(graph: Graph, sid: string): Option[] {
  const source = (seq: string) => '上报来源 ' + graph.agent + ' · 会话 ' + sid + ' · 事件 #' + seq + '\n'
  const labels = { passed: '上报通过', failed: '上报失败', not_run: '未运行' }
  const result: Option[] = graph.checks.map((c) => ({
    seq: c.source_seq,
    name: c.name,
    note: labels[c.result] + (c.result === 'not_run' ? '，不能作为测试证据' : '，待人工核实'),
    locked: c.result === 'not_run',
    value: {
      type: 'test_output',
      text: source(c.source_seq) + c.name + '（' + labels[c.result] + '）\n' + c.summary,
    },
  }))
  if (graph.summary)
    result.push({
      seq: graph.as_of_seq,
      name: '执行摘要',
      note: '请核实是否为有效的实验记录',
      value: { type: 'experiment_text', text: source(graph.as_of_seq) + '执行摘要\n' + graph.summary },
    })
  if (graph.revision_sha && graph.import_job_id)
    result.push({
      seq: '1',
      name: '绑定版本 ' + graph.revision_sha.slice(0, 8),
      note: '快照版本已绑定，本地改动未核对',
      value: { type: 'commit_sha', commit_sha: graph.revision_sha },
    })
  return result
}
export function existing(review: Review, body: Evidence) {
  return review.evidence.find(
    (item) =>
      item.status === body.status &&
      item.type === body.type &&
      (body.type === 'commit_sha' ? item.commit_sha === body.commit_sha : item.text === body.text),
  )
}
export function canFinish(review: Review) {
  return review.task.status === 'doing' && review.evidence.some((e) => e.status === 'submitted')
}
