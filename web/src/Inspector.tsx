import {
  Activity,
  ArrowRight,
  Bot,
  Boxes,
  CheckCheck,
  ChevronRight,
  CodeXml,
  FileCode2,
  GitBranch,
  GitCommitHorizontal,
  X,
} from 'lucide-react'
import { edgeNames, eventInfo, KindIcon, kinds, lines, nodeState, StatusLabel } from './display'
import type { Graph, TraceEdge, TraceEvent, TraceNode } from './protocol'
import type { Api } from './api'
import { lazy, Suspense, useState } from 'react'
const Source = lazy(() => import('./Source').then((mod) => ({ default: mod.Source })))
const ReviewModal = lazy(() => import('./ReviewModal').then((mod) => ({ default: mod.ReviewModal })))

export interface Context {
  api?: Api
  path: string
  project: string
  sid: string
}
interface InspectorProps {
  graph: Graph
  node: TraceNode
  edge?: TraceEdge
  events: TraceEvent[]
  select: (node: TraceNode) => void
  close: () => void
  context: Context
}
function RawEvent({ event }: { event: TraceEvent }) {
  return (
    <details className="raw">
      <summary>
        <ChevronRight size={15} />
        <code>#{event.seq}</code>
        <span>{eventInfo(event).name}</span>
        <CodeXml size={16} />
      </summary>
      <pre>{JSON.stringify(event, null, 2)}</pre>
    </details>
  )
}
export function Inspector({ graph, node, edge, events, select, close, context }: InspectorProps) {
  const [showSource, setShowSource] = useState(false)
  const [showReview, setShowReview] = useState(false)
  const target = edge ? edge.location_id : node.id
  const state = nodeState(node, graph.status)
  const checks = graph.checks.filter((c) => node.kind === 'root' || c.node_id === node.id)
  const related = edge
    ? events.filter((event) => event.seq === edge.source_seq)
    : events.filter(
        (event) =>
          eventInfo(event).id === node.id ||
          (event.type === 'edge.added' &&
            (event.payload.to === node.id || event.payload.location_id === node.id)),
      )
  const name = (id: string) => graph.nodes.find((n) => n.id === id)?.label
  const subtree = new Set([node.id])
  const files = graph.nodes.filter((n) => {
    if (edge) return n.id === edge.location_id
    if (n.parent_id && subtree.has(n.parent_id)) subtree.add(n.id)
    return subtree.has(n.id) && n.kind === 'file'
  })
  return (
    <>
      <div className="panel-title row">
        <Boxes size={17} />
        <b>{edge ? '关系详情' : '节点详情'}</b>
        <button title="收起详情" className="push" onClick={close}>
          <X />
        </button>
      </div>
      <div className="inspector-body">
        <section>
          <div className="row detail-kind">
            {edge ? (
              <>
                <GitBranch size={16} />
                {edgeNames[edge.kind]}关系
              </>
            ) : (
              <>
                <KindIcon kind={node.kind} />
                {kinds[node.kind].name}节点
              </>
            )}
            {state && !edge && <StatusLabel status={state} />}
          </div>
          <h2>
            {edge ? (
              <>
                {name(edge.from)} <ArrowRight size={15} /> {name(edge.to)}
              </>
            ) : (
              node.label
            )}
          </h2>
          {context.api && graph.task_id && (
            <button className="secondary source-action" onClick={() => setShowReview(true)}>
              <CheckCheck />
              任务证据与复盘 #{graph.task_id}
            </button>
          )}
          {showReview && (
            <Suspense fallback={<p>正在打开复盘…</p>}>
              <ReviewModal {...{ context, graph }} close={() => setShowReview(false)} />
            </Suspense>
          )}
          {graph.summary && !edge && ['root', 'feature'].includes(node.kind) && (
            <p className="summary">
              <Bot size={16} />
              执行摘要
              <br />
              {graph.summary}
            </p>
          )}
          {!edge && (
            <dl>
              <dt>节点 ID</dt>
              <dd>
                <code>{node.id}</code>
              </dd>
              {node.parent_id && (
                <>
                  <dt>上级节点</dt>
                  <dd>{name(node.parent_id)}</dd>
                </>
              )}
            </dl>
          )}
        </section>
        <section>
          <h3>
            <FileCode2 /> {edge ? '定位文件' : '关联文件'} <span>{files.length}</span>
          </h3>
          {files.map((f) => (
            <button key={f.id} className="file-item" title={f.path} onClick={() => select(f)}>
              <span className="row">
                <KindIcon kind="file" />
                <b>{f.path?.split(/[\\/]/).at(-1)}</b>
                <code>{lines(f)}</code>
              </span>
              <code>{f.path}</code>
            </button>
          ))}
          {!files.length && <p>尚未上报文件位置</p>}
          <div className="snapshot-note row">
            <GitCommitHorizontal size={15} />
            {graph.revision_sha ? (
              <code title={graph.revision_sha}>
                {graph.revision_sha.slice(0, 8)} · 导入 #{graph.import_job_id}
              </code>
            ) : (
              '未绑定快照，位置来自上报'
            )}
          </div>
          {context.api && target && graph.revision_sha && (
            <button className="secondary source-action" onClick={() => setShowSource(true)}>
              <CodeXml />
              查看源码与提问
            </button>
          )}
          {showSource && target && (
            <Suspense fallback={<p>正在打开源码…</p>}>
              <Source key={target} {...{ context, graph, target }} close={() => setShowSource(false)} />
            </Suspense>
          )}
        </section>
        {!edge && (
          <section>
            <h3>
              <CheckCheck />
              检查结果 <span>{checks.length}</span>
            </h3>
            {checks.map((c) => (
              <div className="check" key={c.source_seq}>
                <div className="row">
                  <b>{c.name}</b>
                  <StatusLabel status={c.result} />
                </div>
                <p>{c.summary}</p>
              </div>
            ))}
            {!checks.length && <p>暂无检查记录</p>}
          </section>
        )}
        <section>
          <h3>
            <Activity />
            来源事件 <span>{related.length}</span>
          </h3>
          {related.map((event) => (
            <RawEvent key={event.seq} event={event} />
          ))}
          {!events.length && <p>正在读取历史事件…</p>}
        </section>
      </div>
    </>
  )
}
