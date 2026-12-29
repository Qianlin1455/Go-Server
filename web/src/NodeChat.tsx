import { useEffect, useRef, useState, type FormEvent } from 'react'
import { ArrowUp, Bot, ChevronRight, ShieldCheck, Square } from 'lucide-react'
import { ApiError, errorText, type Api } from './api'
import { askNode, type Answer } from './askStream'
import { lines } from './display'
import { RoseLoader } from './RoseLoader'

type Citation = Answer['citations'][number]
const provider = import.meta.env.VITE_ASK_PROVIDER?.trim()
interface ChatProps {
  api: Api
  endpoint: string
  file: { path: string; import_job_id: string; revision_sha: string }
  source: { line_start: number; line_end: number }
  lineCount: number
  locate: (citation: Citation) => void
}

export function NodeChat({ api, endpoint, file, source, lineCount, locate }: ChatProps) {
  const [consent, setConsent] = useState(false)
  const [question, setQuestion] = useState('')
  const [sent, setSent] = useState('')
  const [answer, setAnswer] = useState<Answer>()
  const [preview, setPreview] = useState('')
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const [disabled, setDisabled] = useState(false)
  const [failed, setFailed] = useState(false)
  const pending = useRef<AbortController | null>(null)
  const input = useRef<HTMLTextAreaElement>(null)
  const output = useRef<HTMLDivElement>(null)
  const following = useRef(true)
  useEffect(
    () => () => {
      pending.current?.abort()
    },
    [],
  )
  useEffect(() => {
    if (sent && following.current && output.current)
      output.current.scrollTop = output.current.scrollHeight
  }, [preview, answer, sent, message])
  const hints = ['这段代码做了什么？', '哪些分支会提前返回？']
  async function ask(e: FormEvent) {
    e.preventDefault()
    const text = question.trim()
    if (!text || pending.current || disabled || (provider && !consent)) return
    if (new TextEncoder().encode(text).length > 2048) {
      setMessage('问题超过 2 KiB，请缩短。')
      return
    }
    const controller = new AbortController()
    setConsent(false)
    pending.current = controller
    following.current = true
    setSent(text)
    setBusy(true)
    setFailed(false)
    setMessage('')
    setPreview('')
    setAnswer(undefined)
    // Commit at most one preview per paint. Keep the code and graph outside this subtree.
    let frame = 0
    let next = ''
    const flush = () => {
      frame = 0
      if (!controller.signal.aborted) setPreview(next)
    }
    try {
      const { code, data } = await askNode(api, endpoint, text, controller.signal, (value) => {
        next = value
        if (!frame) frame = requestAnimationFrame(flush)
      })
      controller.signal.throwIfAborted()
      if (code === 'INSUFFICIENT_EVIDENCE') {
        setMessage('此位置缺少足够的源码证据，无法回答。')
        return
      }
      if (
        !data?.answer?.trim() ||
        data.import_job_id !== file.import_job_id ||
        data.revision_sha !== file.revision_sha ||
        !Array.isArray(data.citations) ||
        !data.citations.length ||
        data.citations.length > 4 ||
        new Set(data.citations.map((c) => c.evidence_id)).size !== data.citations.length ||
        data.citations.some(
          (c) =>
            c.revision_sha !== file.revision_sha ||
            c.path !== file.path ||
            !c.evidence_id ||
            !/^[0-9a-f]{64}$/i.test(c.content_sha256) ||
            !Number.isSafeInteger(c.line_start) ||
            !Number.isSafeInteger(c.line_end) ||
            c.line_start < 1 ||
            c.line_end > lineCount ||
            c.line_start > c.line_end ||
            c.line_start > source.line_end ||
            c.line_end < source.line_start,
        )
      ) {
        setFailed(true)
        setMessage('回答的引用与所选快照不一致，已隐藏。')
        return
      }
      setAnswer(data)
      setQuestion('')
    } catch (err) {
      if (controller.signal.aborted) setMessage('已停止生成，未保留未经核对的内容。')
      else if (err instanceof ApiError && err.code === 'AI_DISABLED') {
        setDisabled(true)
        setMessage('服务尚未配置模型，仍可查看源码和回放。')
      } else {
        setFailed(true)
        setMessage(
          err instanceof DOMException && err.name === 'TimeoutError'
            ? '模型等待超时，请稍后重试。'
            : errorText(err),
        )
      }
    } finally {
      cancelAnimationFrame(frame)
      pending.current = null
      setPreview('')
      setBusy(false)
    }
  }
  const progress = busy
    ? preview
      ? 'working'
      : 'thinking'
    : answer
      ? 'done'
      : failed
        ? 'error'
        : undefined
  return (
    <section className="node-chat" aria-label="节点问答">
      <div className="chat-head row">
        <Bot size={18} />
        <b>源码问答</b>
        {progress && (
          <span className="push" role="status" aria-live="polite">
            <RoseLoader state={progress} />
            {busy
              ? preview
                ? '生成中，引用待核对'
                : '等待模型响应…'
              : answer
                ? '已核对引用'
                : '回答失败'}
          </span>
        )}
      </div>
      <div
        className="chat-output"
        ref={output}
        onScroll={(e) => {
          const el = e.currentTarget
          following.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48
        }}
      >
        {!sent && (
          <div className="chat-invite">
            <h3>从选中的代码开始</h3>
            <p>你可以询问执行顺序、边界条件或返回值。回答中的引用可跳转到对应源码。</p>
            {hints.map((h) => (
              <button key={h} type="button" onClick={() => setQuestion(h)}>
                {h}
                <ChevronRight />
              </button>
            ))}
          </div>
        )}
        {sent && <p className="chat-prompt">{sent}</p>}
        {busy && preview && (
          <div className="answer streaming" aria-busy="true">
            <p>{preview}</p>
          </div>
        )}
        {message && (
          <p role="status" className="chat-notice">
            {message}
          </p>
        )}
        {answer && (
          <div className="answer">
            <p>{answer.answer}</p>
            <h3>核对引用</h3>
            {answer.citations.map((c) => (
              <div key={c.evidence_id} className="citation">
                <button className="candidate" onClick={() => locate(c)} title={c.path}>
                  <code>
                    {c.path.split('/').at(-1)} {lines(c)} · {c.revision_sha.slice(0, 8)}
                  </code>
                  <ChevronRight />
                </button>
                <details className="hash">
                  <summary>片段 SHA-256</summary>
                  <code>{c.content_sha256}</code>
                </details>
              </div>
            ))}
          </div>
        )}
      </div>
      <form className="composer" onSubmit={ask}>
        <textarea
          aria-label="节点问题"
          rows={3}
          placeholder="询问这段代码…"
          ref={input}
          value={busy ? '' : question}
          disabled={busy || disabled}
          onChange={(e) => setQuestion(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault()
              e.currentTarget.form?.requestSubmit()
            }
          }}
        />
        <div className="row">
          {answer && !question ? (
            <button
              type="button"
              onClick={() => {
                setQuestion(sent)
                input.current?.focus()
              }}
            >
              重用问题
            </button>
          ) : (
            <span>Shift + Enter 换行</span>
          )}
          {busy ? (
            <button
              className="secondary push"
              key="stop"
              type="button"
              onClick={() => pending.current?.abort()}
            >
              <Square size={12} />
              停止生成
            </button>
          ) : (
            <button
              className="primary push"
              key="send"
              disabled={disabled || !question.trim() || (!!provider && !consent)}
            >
              <ArrowUp />
              提问
            </button>
          )}
        </div>
      </form>
      {provider ? (
        <label className="chat-permission">
          <input
            type="checkbox"
            checked={consent}
            disabled={busy || disabled}
            onChange={(e) => setConsent(e.target.checked)}
          />
          <span>允许将本次问题与最多 4 段源码（合计 16 KiB，可能超出选区）发送给 {provider}。</span>
        </label>
      ) : (
        <p className="chat-permission">
          <ShieldCheck size={15} />
          只发送本次问题和相交的源码片段，最多 4 段、合计 16 KiB。范围可能大于选区。
        </p>
      )}
    </section>
  )
}
