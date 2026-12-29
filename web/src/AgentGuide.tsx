import { useEffect, useState, type FormEvent } from 'react'
import { Clipboard, Unplug } from 'lucide-react'
import { Modal } from './Modal'
import { Loading } from './RoseLoader'
import { errorText } from './api'
import type { Context } from './Inspector'
import type { Graph } from './protocol'

export function agentPrompt(context: Context, current?: Graph) {
  const online = !!context.api && !!context.project
  if (online && context.sid && !current) return ''
  const running = online && current?.status === 'running' && !!context.sid
  const target = online
    ? '请先确认 go_server_trace 已连接同一服务、账号和项目 #' + context.project + '，不匹配请停止上报。'
    : '请先确认 go_server_trace 已连接目标项目。'
  const start = running
    ? '网页已经创建执行，session_id=' +
      context.sid +
      '。不要调用 trace_start。根节点编号为 root，标题为 ' +
      JSON.stringify(current.nodes[0]?.label || '') +
      '。' +
      (current.revision_sha
        ? '本次执行绑定版本 ' + current.revision_sha + '，请核实实际代码版本。'
        : '') +
      '请用 trace_node 在 parent_id=root 下添加一个新的 feature，id 在这次执行中必须唯一。'
    : '请用 trace_start 创建一条新执行，标题使用我给出的任务目标。'
  return (
    target +
    start +
    '后续上报沿用同一个 session_id。用 trace_node 记录接口、文件和符号，trace_link 记录已核实的调用，trace_check 如实报告检查结果，最后用 trace_progress 和 trace_finish 收尾。每次确认 delivery=committed 再继续。不要上报密钥、整段源码或原始日志。'
  )
}

function CancelExecution({ context, close }: { context: Context; close: () => void }) {
  const [summary, setSummary] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [abort] = useState(() => new AbortController())
  const [id] = useState(() => crypto.randomUUID())
  useEffect(() => () => abort.abort(), [abort])
  async function cancel(e: FormEvent) {
    e.preventDefault()
    if (!summary.trim() || busy || !context.api) return
    setBusy(true)
    try {
      await context.api.json(context.path + '/events', abort.signal, {
        v: 1,
        operation_id: id,
        type: 'session.finished',
        payload: { outcome: 'cancelled', summary: summary.trim() },
      })
      close()
    } catch (err) {
      if (!abort.signal.aborted) {
        setError(errorText(err) + ' 请先核对最新状态。')
        setBusy(false)
      }
    }
  }
  return (
    <details className="stop-execution">
      <summary>取消本次执行</summary>
      <p>请先停止 Agent 上报。确认后该记录会永久结束，已有事件仍可回放，关联任务状态不变。</p>
      <form className="project-form" onSubmit={cancel}>
        <label>
          取消原因
          <input
            required
            disabled={busy || !!error}
            maxLength={500}
            value={summary}
            onChange={(e) => setSummary(e.target.value)}
          />
        </label>
        {error && <p role="alert">{error}</p>}
        <button className="secondary" disabled={busy || !summary.trim()}>
          {busy ? (
            <Loading>提交中…</Loading>
          ) : (
            <>
              <Unplug />
              确认取消执行
            </>
          )}
        </button>
      </form>
    </details>
  )
}

export function AgentGuide({
  context,
  current,
  close,
}: {
  context: Context
  current?: Graph
  close: () => void
}) {
  const [notice, setNotice] = useState('')
  const running = context.api && current?.status === 'running' && context.sid
  const prompt = agentPrompt(context, current)
  async function copy() {
    try {
      await navigator.clipboard.writeText(prompt)
      setNotice('已复制')
    } catch {
      setNotice('请选中上面的文字手动复制。')
    }
  }
  return (
    <Modal title={running ? '连接 Agent 继续执行' : '连接 Agent 与查看地图'} close={close}>
      {context.api ? (
        <p>
          当前项目 #{context.project}。请确认 MCP 使用同一账号，配置{' '}
          <code>TRACE_PROJECT_ID={context.project}</code>。切换项目后重启 MCP
          服务。适配器会按账号和项目隔离队列。
        </p>
      ) : (
        <p>你正在查看离线示例。登录后点「新建执行」，可以自己填写根节点标题。</p>
      )}
      {running ? (
        <p>当前根节点已创建。把下方内容发给已连接的 Agent，后续事件会显示在这张地图上。</p>
      ) : (
        current &&
        context.api && <p>这次执行已结束。点击「新建执行」可另起一张地图，历史事件不会改变。</p>
      )}
      {prompt ? (
        <>
          <h3>发给 Codex 或 Claude Code</h3>
          <p className="prompt-sample">{prompt}</p>
          <div className="row">
            <button className="secondary" onClick={() => void copy()}>
              <Clipboard />
              复制上报要求
            </button>
            <span role="status">{notice}</span>
          </div>
        </>
      ) : (
        <p>尚未确认执行状态。请在当前地图加载完成后复制上报要求。</p>
      )}
      <h3>操作提示</h3>
      <p>
        单击节点查看事实，双击打开解读。绑定快照后，可对有源码的文件节点提问。拖动时间轴回放，点「回到最新」继续跟随。
      </p>
      <p>
        调用图中，圆点是发起方，箭头指向目标。实线表示调用，虚线表示导入。点击连线查看原始事件。关系较多时，选中节点再点「只看上下游」可单独查看直接关联。
      </p>
      {running && <CancelExecution context={context} close={close} />}
    </Modal>
  )
}
