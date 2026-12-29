import { lazy, Suspense, useEffect, useMemo, useState, type ReactNode } from 'react'
import {
  Activity,
  ArrowRight,
  Bot,
  CheckCheck,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  CodeXml,
  Crosshair,
  FileCode2,
  GitCommitHorizontal,
  Maximize2,
  Minimize2,
  PanelRightOpen,
  X,
} from 'lucide-react'
import {
  actionNames,
  edgeNames,
  eventInfo,
  filesInBranch,
  KindIcon,
  kinds,
  lines,
  nodeState,
  StatusLabel,
} from './display'
import type { Graph, TraceEdge, TraceEvent, TraceNode } from './protocol'
import type { Api } from './api'
import { Loading } from './RoseLoader'
const ReviewModal = lazy(() => import('./ReviewModal').then((mod) => ({ default: mod.ReviewModal })))
const Source = lazy(() => import('./Source').then((mod) => ({ default: mod.Source })))

export interface Context {
  api?: Api
  path: string
  project: string
  sid: string
}
export type Insight = 'facts' | 'agent'
interface InspectorProps {
  graph: Graph
  node: TraceNode
  edge?: TraceEdge
  events: TraceEvent[]
  select: (node: TraceNode) => void
  locate: () => void
  context: Context
  expanded: boolean
  toggle: () => void
  panel?: Insight
  setPanel: (mode?: Insight) => void
}
function RawEvent({ event }: { event: TraceEvent }) {
  const info = eventInfo(event)
  return (
    <details className="raw">
      <summary>
        <ChevronRight size={15} />
        <code>#{event.seq}</code>
        <span>{info.name}</span>
        {event.created_at && <time title={event.created_at}>{event.created_at.slice(11, 19)}</time>}
        <CodeXml size={16} />
      </summary>
      <pre>{JSON.stringify(event, null, 2)}</pre>
    </details>
  )
}

function Rows<T>({
  items,
  render,
  empty,
  newestFirst = false,
}: {
  items: T[]
  render: (item: T) => ReactNode
  empty: string
  newestFirst?: boolean
}) {
  const [limit, setLimit] = useState(16)
  if (!items.length) return <p>{empty}</p>
  const page = newestFirst ? items.slice(-limit).reverse() : items.slice(0, limit)
  return (
    <>
      {page.map(render)}
      {items.length > limit && <button onClick={() => setLimit((old) => old + 16)}>显示更多</button>}
    </>
  )
}

function FileRow({ file, select }: { file: TraceNode; select: (n: TraceNode) => void }) {
  return (
    <button className="file-item" title={file.path} onClick={() => select(file)}>
      <KindIcon kind="file" />
      <code>{file.path}</code>
      {file.action && <span>{actionNames[file.action]}</span>}
      {file.line_start && <code>{lines(file)}</code>}
    </button>
  )
}

function Links({
  links,
  byId,
  id,
  select,
}: {
  links: TraceEdge[]
  byId: Map<string, TraceNode>
  id: string
  select: InspectorProps['select']
}) {
  return (
    <Rows
      items={links}
      empty="此处尚未记录调用或导入关系。"
      render={(link) => {
        const start = byId.get(link.from)
        const end = byId.get(link.to)
        const file = link.location_id && byId.get(link.location_id)
        const direction = id === link.from ? '下游' : id === link.to ? '上游' : '调用位置'
        return (
          <div className="relation" key={link.source_seq}>
            <span>
              {direction} · {edgeNames[link.kind]} #{link.source_seq}
            </span>
            {start && <button onClick={() => select(start)}>{start.label}</button>}
            <ArrowRight size={14} />
            {end && <button onClick={() => select(end)}>{end.label}</button>}
            {file && (
              <button className="link-file" onClick={() => select(file)}>
                <FileCode2 />
                {file.label} {lines(file)}
              </button>
            )}
          </div>
        )
      }}
    />
  )
}

type Section = 'overview' | 'files' | 'links' | 'events'
export function Inspector({
  graph,
  node,
  edge,
  events,
  select,
  locate,
  context,
  expanded,
  toggle,
  panel,
  setPanel,
}: InspectorProps) {
  const [section, setSection] = useState<Section>('overview')
  const [showReview, setShowReview] = useState(false)
  const target = edge ? edge.location_id : node.id
  const state = nodeState(node, graph.status)
  const checks = useMemo(
    () => (node.kind === 'root' ? graph.checks : graph.checks.filter((c) => c.node_id === node.id)),
    [graph.checks, node.kind, node.id],
  )
  const related = useMemo(
    () =>
      edge
        ? events.filter((e) => e.seq === edge.source_seq)
        : events.filter(
            (e) =>
              eventInfo(e).id === node.id ||
              (e.type === 'edge.added' &&
                (e.payload.to === node.id || e.payload.location_id === node.id)),
          ),
    [events, edge, node.id],
  )
  const byId = useMemo(() => new Map(graph.nodes.map((n) => [n.id, n])), [graph.nodes])
  const relations = useMemo(
    () =>
      edge
        ? [edge]
        : graph.edges.filter(
            (e) =>
              e.kind !== 'contains' &&
              (e.from === node.id || e.to === node.id || e.location_id === node.id),
          ),
    [edge, graph.edges, node.id],
  )
  const files = useMemo(
    () =>
      edge ? graph.nodes.filter((n) => n.id === edge.location_id) : filesInBranch(graph.nodes, node.id),
    [graph.nodes, node.id, edge],
  )
  const title = edge
    ? (byId.get(edge.from)?.label ?? edge.from) + ' → ' + (byId.get(edge.to)?.label ?? edge.to)
    : node.label
  const tabs: [Section, string, number?][] = [
    ['overview', '概览'],
    ['files', '关联文件', files.length],
    ['links', '调用关系', relations.length],
    ['events', '来源事件', related.length],
  ]
  const canAsk = context.api && graph.revision_sha && target
  const locations = (
    <Rows
      items={files}
      empty="还没有上报文件位置。"
      render={(f) => <FileRow key={f.id} file={f} select={select} />}
    />
  )
  const raw = (
    <Rows
      items={related}
      newestFirst
      empty={events.length ? '暂无关联事件。' : '正在读取历史事件…'}
      render={(e) => <RawEvent key={e.seq} event={e} />}
    />
  )
  const links = <Links links={relations} byId={byId} id={node.id} select={select} />
  const summary = graph.summary && (node.kind === 'root' || node.kind === 'feature') ? graph.summary : ''
  const origin = (
    <div className="snapshot-note row">
      <GitCommitHorizontal size={14} />
      {graph.revision_sha ? (
        <code title={graph.revision_sha}>
          {graph.revision_sha.slice(0, 8)} · 导入 #{graph.import_job_id}
        </code>
      ) : (
        '未绑定快照，位置来自上报'
      )}
    </div>
  )
  const checkList = (
    <Rows
      items={checks}
      newestFirst
      empty="尚无检查记录。"
      render={(c) => (
        <div className="check" key={c.source_seq}>
          <div className="row">
            <StatusLabel status={c.result} />
            <b>{c.name}</b>
            <code>#{c.source_seq}</code>
          </div>
          <p>{c.summary}</p>
        </div>
      )}
    />
  )
  const about = (
    <div className="about">
      <div className="row detail-kind">
        <KindIcon kind={node.kind} />
        {kinds[node.kind].name}
        {state && <StatusLabel status={state} />}
        <span>事件 #{node.created_seq}</span>
        {node.parent_id && <span>上级 · {byId.get(node.parent_id)?.label}</span>}
      </div>
      {node.path && (
        <p>
          <code>
            {node.path} {lines(node)}
          </code>
        </p>
      )}
      {summary && <p className="summary">{summary}</p>}
      {origin}
    </div>
  )
  return (
    <>
      <section className={'inspector' + (expanded ? ' expanded' : '')} aria-label="事实详情">
        <div className="panel-title row">
          <span>{edge ? '关系详情' : '事实详情'}</span>
          <h2 title={title}>{title}</h2>
          <div className="row push">
            {context.api && graph.task_id && (
              <button title="任务证据与复盘" onClick={() => setShowReview(true)}>
                <CheckCheck />
                任务证据与复盘 #{graph.task_id}
              </button>
            )}
            {canAsk && (
              <button className="source-action" onClick={() => setPanel('agent')}>
                <CodeXml />
                查看源码与提问
              </button>
            )}
            <button title="打开解读" onClick={() => setPanel('facts')}>
              <PanelRightOpen />
              <span>打开解读</span>
            </button>
            <button title={expanded ? '收起详情' : '展开详情'} aria-expanded={expanded} onClick={toggle}>
              {expanded ? <ChevronDown /> : <ChevronUp />}
              <span>{expanded ? '收起' : '展开'}</span>
            </button>
          </div>
        </div>
        {expanded && (
          <>
            <div className="info-tabs">
              {tabs.map(([key, label, count]) => (
                <button key={key} aria-pressed={section === key} onClick={() => setSection(key)}>
                  {label}
                  {count !== undefined && <span>{count}</span>}
                </button>
              ))}
            </div>
            <div key={node.id + '/' + section} className="inspector-body">
              {section === 'overview' &&
                (edge ? (
                  <>
                    <div className="row detail-kind">
                      {edgeNames[edge.kind]}关系 · 事件 #{edge.source_seq}
                    </div>
                    {locations}
                    {raw}
                  </>
                ) : (
                  <div className="overview">
                    {about}
                    {!!checks.length && <div className="checks">{checkList}</div>}
                  </div>
                ))}
              {section === 'files' && locations}
              {section === 'links' && links}
              {section === 'events' && raw}
            </div>
          </>
        )}
      </section>
      {showReview && (
        <Suspense fallback={<Loading>正在打开复盘…</Loading>}>
          <ReviewModal {...{ context, graph }} close={() => setShowReview(false)} />
        </Suspense>
      )}
      {panel && (
        <InsightPane key={node.id} {...{ panel, setPanel, title, locate, graph, context, target }}>
          {edge ? links : about}
          <section>
            <h3>
              <Activity />
              关联事件 <span>{related.length}</span>
            </h3>
            {raw}
          </section>
          {!!files.length && (
            <section>
              <h3>
                <FileCode2 />
                源码位置
              </h3>
              {locations}
            </section>
          )}
          {!edge && !!checks.length && (
            <section>
              <h3>
                <CheckCheck />
                检查结果
              </h3>
              {checkList}
            </section>
          )}
          {!edge && !!relations.length && (
            <section>
              <h3>上下游关系</h3>
              {links}
            </section>
          )}
          <section>
            <h3>元信息</h3>
            <p>
              节点 ID <code>{node.id}</code>
            </p>
            {context.sid && (
              <p>
                执行 ID <code>{context.sid}</code>
              </p>
            )}
          </section>
        </InsightPane>
      )}
    </>
  )
}

type PaneProps = Pick<InspectorProps, 'graph' | 'context' | 'locate' | 'setPanel'> & {
  panel: Insight
  target?: string
  title: string
  children: ReactNode
}

function InsightPane({ panel, setPanel, title, target, graph, context, locate, children }: PaneProps) {
  const [wide, setWide] = useState(false)
  const [visited, setVisited] = useState(panel === 'agent')
  useEffect(() => {
    if (panel === 'agent') setVisited(true)
  }, [panel])
  return (
    <aside className={'insight' + (wide ? ' wide' : '')} role="dialog" aria-label="节点解读">
      <div className="insight-heading row">
        <Bot size={18} />
        <b>节点解读</b>
        <button
          className="push"
          title="图中定位"
          onClick={() => {
            setWide(false)
            locate()
          }}
        >
          <Crosshair />
          图中定位
        </button>
        <button title={wide ? '恢复侧栏' : '展开阅读'} onClick={() => setWide(!wide)}>
          {wide ? <Minimize2 /> : <Maximize2 />}
        </button>
        <button title="关闭" aria-label="关闭解读" onClick={() => setPanel()}>
          <X />
        </button>
      </div>
      <h2 title={title}>{title}</h2>
      <div className="info-tabs">
        <button aria-pressed={panel === 'facts'} onClick={() => setPanel('facts')}>
          事实
        </button>
        <button aria-pressed={panel === 'agent'} onClick={() => setPanel('agent')}>
          Agent 问答
        </button>
      </div>
      <div hidden={panel !== 'facts'} className="facts-scroll">
        {children}
      </div>
      <div hidden={panel !== 'agent'} className="source-pane">
        {!context.api || !graph.revision_sha || !target ? (
          <div className="no-binding">
            <h3>此处没有可核对的源码</h3>
            <p>
              {!context.api
                ? '离线样例只包含事件。登录后，选择绑定过成功导入的执行即可提问。'
                : !graph.revision_sha
                  ? '本次执行没有绑定源码快照。新建执行时可指定已成功导入的 import_job_id。'
                  : '这条关系没有上报文件位置，请选择有行号的文件节点。'}
            </p>
            <button className="secondary" onClick={() => setPanel('facts')}>
              查看已上报的事实
            </button>
          </div>
        ) : (
          (panel === 'agent' || visited) && (
            <Suspense fallback={<Loading>正在打开源码…</Loading>}>
              <Source context={context} graph={graph} target={target} />
            </Suspense>
          )
        )}
      </div>
    </aside>
  )
}
