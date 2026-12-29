import { useEffect, useRef, useState, type FormEvent } from 'react'
import { BookOpen, CornerDownLeft, GitCommitHorizontal, Send } from 'lucide-react'
import { ApiError, errorText } from './api'
import { lines } from './display'
import type { Context } from './Inspector'
import { Modal } from './Modal'
import type { Graph } from './protocol'

const messages = {
  available: '可查看快照',
  unbound: '执行未绑定快照。',
  file_missing: '此文件不在绑定的快照里，仅显示上报位置。',
  out_of_range: '上报的行号超出该版本文件范围。',
  choose_file: '此节点有多个文件，请先选择一个。',
  no_location: '没有可定位的行号，请选择带行号的文件。',
}
interface Candidate {
  node_id: string
  path: string
  line_start?: number
  line_end?: number
}
interface Version {
  import_job_id: string
  revision_sha: string
}
interface Range {
  line_start: number
  line_end: number
}
interface Location extends Version, Range {
  node_id: string
  status: keyof typeof messages
  candidates: Candidate[]
  path: string
  file_id: string
  content_sha256: string
}
interface SourceFile extends Version {
  path: string
  file_id: string
  content_sha256: string
  content: string
}
interface Citation extends Range {
  evidence_id: string
  revision_sha: string
  path: string
  content_sha256: string
}
interface Answer extends Version {
  answer: string
  citations: Citation[]
}

interface SourceProps {
  context: Context
  graph: Graph
  target: string
  close: () => void
}

export function Source({ context, graph, target, close }: SourceProps) {
  const [selected, setSelected] = useState(target)
  const [source, setSource] = useState<Location>()
  const [file, setFile] = useState<SourceFile>()
  const [error, setError] = useState('')
  const [retry, setRetry] = useState(0)
  const endpoint = context.path + '/nodes/' + encodeURIComponent(selected)
  const api = context.api!
  const ids = new Set(graph.nodes.filter((n) => n.kind === 'file').map((n) => n.id))
  useEffect(() => {
    const abort = new AbortController()
    const { signal } = abort
    setError('')
    setSource(undefined)
    setFile(undefined)
    async function load() {
      if (selected === '.' || selected === '..') throw new Error()
      const location = (await api.json<Location>(endpoint + '/source', signal)).data
      if (location.node_id !== selected) throw new Error()
      if (
        location.status !== 'unbound' &&
        (location.revision_sha !== graph.revision_sha || location.import_job_id !== graph.import_job_id)
      )
        throw new ApiError(409, 'WRONG_VERSION', '快照版本与执行绑定不一致，已停止读取。')
      setSource(location)
      if (location.status !== 'available') return
      if (!location.candidates.some((item) => ids.has(item.node_id)))
        throw new ApiError(409, 'IN_FUTURE', '当前回放位置还没有对应文件。')
      const result = (
        await api.json<SourceFile>(
          '/projects/' + context.project + '/source-files/' + location.file_id,
          signal,
        )
      ).data
      if (
        result.import_job_id !== location.import_job_id ||
        result.revision_sha !== location.revision_sha ||
        result.file_id !== location.file_id ||
        result.path !== location.path ||
        result.content_sha256 !== location.content_sha256
      )
        throw new ApiError(409, 'WRONG_FILE', '源码版本、路径或内容哈希不一致，已停止显示。')
      setFile(result)
    }
    void load().catch((err) => {
      if (!signal.aborted) setError(errorText(err))
    })
    return () => abort.abort()
  }, [api, context.project, endpoint, selected, retry, graph.revision_sha, graph.import_job_id])
  return (
    <Modal title="快照源码与节点问答" close={close} wide>
      <div className="row origin">
        <GitCommitHorizontal size={16} />
        <code>{graph.revision_sha}</code>
        <span>导入 #{graph.import_job_id}</span>
      </div>
      <p>这里只显示固定版本的源码。本地改动未核对。</p>
      {error ? (
        <p role="alert">
          {error} <button onClick={() => setRetry(retry + 1)}>重试</button>
        </p>
      ) : !source ? (
        <p>正在定位文件…</p>
      ) : (
        <>
          {source.status === 'choose_file' && (
            <>
              <p>{messages.choose_file}</p>
              {source.candidates
                .filter((c) => ids.has(c.node_id))
                .map((c) => (
                  <button className="candidate" key={c.node_id} onClick={() => setSelected(c.node_id)}>
                    <BookOpen />
                    <code>
                      {c.path} {lines(c)}
                    </code>
                  </button>
                ))}
            </>
          )}
          {source.status === 'available' ? (
            file ? (
              <CodeAndAsk key={selected} {...{ context, endpoint, file, source }} />
            ) : (
              <p>读取源码中…</p>
            )
          ) : (
            source.status !== 'choose_file' && <p>{messages[source.status]}</p>
          )}
        </>
      )}
    </Modal>
  )
}

function CodeAndAsk({
  context,
  endpoint,
  file,
  source,
}: {
  context: Context
  endpoint: string
  file: SourceFile
  source: Location
}) {
  const [selection, setSelection] = useState<Range>(source)
  const [question, setQuestion] = useState('')
  const [answer, setAnswer] = useState<Answer>()
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const [disabled, setDisabled] = useState(false)
  const [controller] = useState(() => new AbortController())
  const code = useRef<HTMLPreElement>(null)
  const contents = file.content.split(/\r\n|\n|\r/)
  const start = Math.max(1, selection.line_start - 6)
  const end = Math.min(contents.length, selection.line_end + 6)
  useEffect(() => () => controller.abort(), [controller])
  useEffect(() => {
    const element = code.current!
    const highlight = element.querySelector('mark')
    if (highlight) element.scrollTop = highlight.offsetTop - 70
    if (selection !== source) element.scrollIntoView({ block: 'nearest' })
  }, [selection, source])
  async function ask(e: FormEvent) {
    e.preventDefault()
    const text = question.trim()
    if (!text || busy || disabled) return
    if (new TextEncoder().encode(text).length > 2048) {
      setMessage('问题超过 2 KiB，请缩短。')
      return
    }
    setMessage('')
    setAnswer(undefined)
    setBusy(true)
    try {
      const { code, data } = await context.api!.json<Answer>(endpoint + '/ask', controller.signal, {
        question: text,
      })
      if (code === 'INSUFFICIENT_EVIDENCE') {
        setMessage('此位置缺少足够的源码证据，无法回答。')
        return
      }
      if (
        data.import_job_id !== file.import_job_id ||
        data.revision_sha !== file.revision_sha ||
        !data.citations?.length ||
        data.citations.some(
          (c) =>
            c.revision_sha !== file.revision_sha ||
            c.path !== file.path ||
            !c.evidence_id ||
            !/^[0-9a-f]{64}$/i.test(c.content_sha256) ||
            c.line_start < 1 ||
            c.line_end > contents.length ||
            c.line_start > c.line_end ||
            c.line_start > source.line_end ||
            c.line_end < source.line_start,
        )
      ) {
        setMessage('回答的引用与所选快照不一致，已隐藏。')
        return
      }
      setAnswer(data)
    } catch (err) {
      if (err instanceof ApiError && err.code === 'AI_DISABLED') {
        setDisabled(true)
        setMessage('服务尚未配置模型，仍可查看源码和回放。')
      } else setMessage(errorText(err))
    } finally {
      setBusy(false)
    }
  }
  return (
    <>
      <div className="row origin">
        <code>
          {file.path} {lines(selection)}
        </code>
        {selection !== source && (
          <button onClick={() => setSelection(source)}>
            <CornerDownLeft />
            返回上报位置
          </button>
        )}
      </div>
      <pre className="source-code" ref={code} tabIndex={0}>
        {contents.slice(start - 1, end).map((line, i) => {
          const number = start + i
          const row = (
            <>
              <span>{number}</span>
              {line || ' '}
            </>
          )
          return number >= selection.line_start && number <= selection.line_end ? (
            <mark key={number}>{row}</mark>
          ) : (
            <div key={number}>{row}</div>
          )
        })}
      </pre>
      <details className="hash">
        <summary>文件 SHA-256</summary>
        <code>{file.content_sha256}</code>
      </details>
      <form onSubmit={ask}>
        <p>
          点击提问后，将把你的问题和此版本中与上报位置相交的源码片段发送给模型，最多 4 段，共 16 KiB。
        </p>
        <div className="row">
          <input
            aria-label="节点问题"
            placeholder="这段代码会在什么条件下提前返回？"
            value={question}
            disabled={busy || disabled}
            onChange={(e) => setQuestion(e.target.value)}
          />
          <button className="primary" disabled={busy || disabled || !question.trim()}>
            <Send />
            {busy ? '等待中…' : '提问'}
          </button>
        </div>
      </form>
      {message && <p role="status">{message}</p>}
      {answer && (
        <div className="answer">
          <p>{answer.answer}</p>
          <h3>核对引用</h3>
          {answer.citations.map((c) => (
            <button className="candidate" key={c.evidence_id} onClick={() => setSelection(c)}>
              <code>
                {c.path} {lines(c)} · {c.revision_sha.slice(0, 8)}
                <br />
                片段 SHA-256 {c.content_sha256}
              </code>
            </button>
          ))}
        </div>
      )}
    </>
  )
}
