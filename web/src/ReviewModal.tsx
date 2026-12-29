import { useEffect, useRef, useState } from 'react'
import { ClipboardCheck, RefreshCw } from 'lucide-react'
import { ApiError, errorText } from './api'
import type { Context } from './Inspector'
import type { Graph } from './protocol'
import { Modal } from './Modal'
import { Loading } from './RoseLoader'
import {
  options,
  existing,
  canFinish,
  evidenceTypes,
  taskStates,
  type Review,
  type Evidence,
} from './evidence'

type Props = {
  context: Context
  close: () => void
} & ({ graph: Graph; taskId?: never } | { graph?: never; taskId: string })
export function ReviewModal({ context, graph, taskId, close }: Props) {
  const [review, setReview] = useState<Review>()
  const [chosen, setChosen] = useState<string>()
  const [preview, setPreview] = useState<Evidence>()
  const [finish, setFinish] = useState<number>()
  const [message, setMessage] = useState('')
  const [busy, setBusy] = useState(false)
  const [abort] = useState(() => new AbortController())
  const lock = useRef(false)
  const api = context.api!
  const id = graph?.task_id ?? taskId
  const base = '/tasks/' + id
  const candidates = graph ? options(graph, context.sid) : []
  const selected = candidates.find((item) => item.seq === chosen && !item.locked)
  const pick = (status: Evidence['status']) => ({ ...selected!.value, status })
  const confirmed = (body: Evidence) => review && existing(review, body)

  async function read() {
    const result = (await api.json<Review>(base + '/retrospective', abort.signal)).data
    if (result.task.id !== id || result.task.project_id !== context.project)
      throw new ApiError(409, 'MISMATCH', '关联任务与当前项目不一致。')
    setReview(result)
    return result
  }
  function clearConfirmation() {
    setFinish(undefined)
    setPreview(undefined)
  }
  async function run(action: () => Promise<void>) {
    if (lock.current) return
    lock.current = true
    setBusy(true)
    setMessage('')
    try {
      await action()
    } catch (err) {
      setReview(undefined)
      setMessage('无法核对任务，请刷新复盘后再操作。' + errorText(err))
    } finally {
      lock.current = false
      setBusy(false)
    }
  }
  function refresh() {
    clearConfirmation()
    void run(async () => {
      await read()
    })
  }
  useEffect(() => {
    refresh()
    return () => abort.abort()
  }, [])

  function save(body: Evidence) {
    if (confirmed(body)) return
    void run(async () => {
      clearConfirmation()
      let unknown = false
      try {
        await api.json(base + '/evidence', abort.signal, body)
      } catch (err) {
        if (abort.signal.aborted) return
        if (err instanceof ApiError && err.status >= 400 && err.status < 500 && err.status !== 408) {
          setMessage(errorText(err))
          return
        }
        unknown = true
      }
      // A missing response is ambiguous: never repeat a write without a fresh retrospective.
      const current = await read()
      if (existing(current, body)) {
        setMessage(
          unknown
            ? '响应中断，复盘已找到相同证据，无需重试。'
            : body.status === 'draft'
              ? '草稿已保存，尚不能用于完成任务。'
              : '证据已提交，任务状态保持不变。',
        )
      } else {
        setMessage('复盘暂未发现相同证据。请稍后再次刷新核对，再决定是否重新提交。')
      }
    })
  }
  function prepareFinish() {
    void run(async () => {
      const current = await read()
      if (canFinish(current)) setFinish(current.task.version)
      else setMessage('任务状态或证据已变化，请核对复盘。')
    })
  }
  function complete(version: number) {
    void run(async () => {
      clearConfirmation()
      let error: unknown
      try {
        await api.json(base + '/status', abort.signal, { status: 'done', version }, 'PATCH')
      } catch (err) {
        error = err
      }
      const current = await read()
      if (error instanceof ApiError && error.code === 'VERSION_CONFLICT')
        setMessage('版本冲突，已刷新复盘，请重新核对并确认。')
      else if (error) setMessage('操作结果请以最新复盘为准。' + errorText(error))
      else
        setMessage(
          current.task.status === 'done' ? '任务已完成，请核对状态审计。' : '请刷新复盘确认最新状态。',
        )
    })
  }
  return (
    <Modal title={'任务证据与复盘 #' + id} close={close} wide>
      <div className="review-heading row">
        <b>{review?.task.title}</b>
        {review && (
          <span>
            {taskStates[review.task.status]} · v{review.task.version}
          </span>
        )}
        <button className="push secondary" disabled={busy} onClick={refresh}>
          <RefreshCw />
          刷新复盘
        </button>
      </div>
      {graph ? (
        <p>
          来源 {graph.agent} · 会话 <code>{context.sid}</code>
        </p>
      ) : (
        <p>在关联执行的任务地图中打开「任务证据与复盘」，可从检查结果、执行摘要和源码版本提取证据。</p>
      )}
      {message && (
        <p role="status" className="notice">
          {message}
        </p>
      )}
      {busy && (
        <p>
          <Loading>正在核对任务…</Loading>
        </p>
      )}
      {review && (
        <>
          {graph && review.task.status !== 'done' && !finish && (
            <section className="review-section">
              <h3>可选证据</h3>
              {!candidates.length && <p>尚无检查报告、执行摘要或绑定版本。</p>}
              {candidates.map((item) => (
                <label key={item.seq} className="option">
                  <input
                    type="radio"
                    name="evidence"
                    checked={chosen === item.seq}
                    disabled={busy || item.locked}
                    onChange={() => {
                      setChosen(item.seq)
                      clearConfirmation()
                      setMessage('')
                    }}
                  />
                  <code>#{item.seq}</code>
                  <span>
                    <b>{item.name}</b> · {evidenceTypes[item.value.type]}
                  </span>
                  <small>{item.note}</small>
                </label>
              ))}
              {selected && (
                <>
                  <h3>提交预览</h3>
                  <pre>{selected.value.text || selected.value.commit_sha}</pre>
                  {selected.value.type === 'commit_sha' && (
                    <p>仅提交绑定的版本号。此版本不证明当前工作区的改动已经提交。</p>
                  )}
                  {preview ? (
                    <div className="review-confirm">
                      <p>
                        {preview.status === 'draft'
                          ? '确认保存为草稿？草稿不能用于完成任务。'
                          : '请人工核对以上内容。确认后将新增一条正式证据，任务状态保持不变。'}
                      </p>
                      <button
                        className="primary"
                        disabled={busy || !!confirmed(preview)}
                        onClick={() => save(preview)}
                      >
                        {preview.status === 'draft' ? '确认保存草稿' : '确认提交证据'}
                      </button>
                      <button disabled={busy} onClick={clearConfirmation}>
                        取消
                      </button>
                    </div>
                  ) : (
                    <div className="row">
                      {(['draft', 'submitted'] as const).map((status) => (
                        <button
                          key={status}
                          className={status === 'draft' ? 'secondary' : 'primary'}
                          disabled={busy || !!confirmed(pick(status))}
                          onClick={() => setPreview(pick(status))}
                        >
                          {status === 'draft'
                            ? confirmed(pick(status))
                              ? '已有草稿'
                              : '保存草稿'
                            : confirmed(pick(status))
                              ? '已有相同证据'
                              : '提交证据'}
                        </button>
                      ))}
                    </div>
                  )}
                </>
              )}
            </section>
          )}
          {(['submitted', 'draft'] as const).map((status) => {
            const items = review.evidence.filter((item) => item.status === status)
            return (
              <section className="review-section" key={status}>
                <h3>
                  {status === 'draft' ? '草稿' : '已提交证据'} <span>{items.length}</span>
                </h3>
                {items.map((item) => (
                  <details className="evidence-row" key={item.id}>
                    <summary>
                      #{item.id} · {evidenceTypes[item.type]}
                    </summary>
                    <pre>{item.text || item.commit_sha || '空草稿'}</pre>
                  </details>
                ))}
              </section>
            )
          })}
          <section className="review-section">
            <h3>状态审计</h3>
            {!review.audits.length && <p>暂无状态变更记录</p>}
            {review.audits.map((item) => (
              <div className="audit" key={item.id}>
                {taskStates[item.from_status]} v{item.from_version} → {taskStates[item.to_status]} v
                {item.to_version}
              </div>
            ))}
          </section>
          {review.task.status !== 'done' &&
            (finish !== undefined ? (
              <div className="review-confirm">
                <p>已核对最新状态为进行中，版本 v{finish}。请确认已验收证据，完成后将写入状态审计。</p>
                <button className="primary" disabled={busy} onClick={() => complete(finish)}>
                  确认完成任务
                </button>
                <button onClick={clearConfirmation}>取消</button>
              </div>
            ) : (
              <div className="review-heading row">
                <button
                  className="primary"
                  disabled={busy || !!preview || !canFinish(review)}
                  onClick={prepareFinish}
                >
                  <ClipboardCheck />
                  完成任务
                </button>
                <small>仅进行中且已有正式证据的任务可完成。</small>
              </div>
            ))}
        </>
      )}
    </Modal>
  )
}
