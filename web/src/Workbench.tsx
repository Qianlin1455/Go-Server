import {
  lazy,
  Suspense,
  useCallback,
  useDeferredValue,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import {
  Bot,
  CircleHelp,
  Cable,
  Focus,
  GitBranch,
  ListTree,
  Network,
  PanelLeft,
  Search,
  Unplug,
  ChevronDown,
  ChevronUp,
} from 'lucide-react'
import { Inspector, type Context, type Insight } from './Inspector'
import { Timeline, usePlayback } from './Timeline'
import { AgentGuide } from './AgentGuide'
import { route } from './workspace'
import { Loading, RoseLoader } from './RoseLoader'
import type { RoseState } from './rose'
import { eventInfo, KindIcon } from './display'
import { project, visibleGraph, type View } from './projection'
import type { TraceEdge, TraceNode, TraceEvent, Graph } from './protocol'
import type { Snapshot } from './feed'
import type { GraphFocus } from './Canvas'
const Canvas = lazy(() => import('./Canvas'))

interface WorkbenchProps {
  context: Context
  snapshot?: Snapshot
  message?: string
  navigation: ReactNode
  account: ReactNode
}
type Frame = { position: number; events: TraceEvent[]; graph: Graph }
const empty: TraceEvent[] = []

function mapActivity(snapshot: Snapshot, playing: boolean, paused: boolean): RoseState | undefined {
  if (playing) return 'working'
  if (paused || snapshot.connection === '正在重连') return 'waiting'
  if (snapshot.graph.status === 'running') return 'working'
  if (snapshot.graph.status === 'completed') return 'done'
  if (snapshot.graph.status === 'failed') return 'error'
}

function Explorer({
  nodes,
  active,
  select,
}: {
  nodes: TraceNode[]
  active?: string
  select: (n: TraceNode) => void
}) {
  const [query, setQuery] = useState('')
  const [limit, setLimit] = useState(60)
  const term = useDeferredValue(query.trim().toLowerCase())
  const matches = useMemo(
    () =>
      term ? nodes.filter((n) => (n.label + ' ' + (n.path || '')).toLowerCase().includes(term)) : nodes,
    [nodes, term],
  )
  return (
    <section className="explorer">
      <div className="row section-heading">
        <b>节点索引</b>
        <span>{matches.length}</span>
      </div>
      <label className="search">
        <Search size={14} />
        <input
          placeholder="查找节点或路径"
          aria-label="查找节点或路径"
          value={query}
          onChange={(e) => {
            setQuery(e.target.value)
            setLimit(60)
          }}
        />
      </label>
      <div className="node-list">
        {matches.slice(0, limit).map((n) => (
          <button
            key={n.id}
            className="row"
            title={n.label}
            aria-pressed={n.id === active}
            onClick={() => select(n)}
          >
            <KindIcon kind={n.kind} />
            <span>{n.label}</span>
            <code>#{n.created_seq}</code>
          </button>
        ))}
        {matches.length > limit && <button onClick={() => setLimit((l) => l + 60)}>显示更多节点</button>}
        {!matches.length && <p>没有匹配的节点</p>}
      </div>
    </section>
  )
}

function EventLog({
  events,
  index,
  seek,
}: {
  events: TraceEvent[]
  index: number
  seek: (n: number) => void
}) {
  const [open, setOpen] = useState(false)
  const [page, setPage] = useState<number>()
  const group = 30
  const offset =
    Math.min(page ?? Math.floor((index - 1) / group), Math.floor((events.length - 1) / group)) * group
  if (!events.length) return null
  return (
    <section className="event-log">
      <div className="row">
        <button
          onClick={() => {
            setOpen(!open)
            setPage(undefined)
          }}
          aria-expanded={open}
        >
          {open ? <ChevronDown /> : <ChevronUp />}事件记录
        </button>
        {open && (
          <>
            <button disabled={!offset} onClick={() => setPage(offset / group - 1)}>
              上页
            </button>
            <small>
              {offset + 1}–{Math.min(offset + group, events.length)}
            </small>
            <button
              disabled={offset + group >= events.length}
              onClick={() => setPage(offset / group + 1)}
            >
              下页
            </button>
          </>
        )}
      </div>
      {open && (
        <div className="log-items">
          {events.slice(offset, offset + group).map((e) => {
            const info = eventInfo(e)
            const label =
              e.type === 'node.added'
                ? e.payload.label
                : e.type === 'check.reported'
                  ? e.payload.name
                  : e.type === 'session.started'
                    ? e.payload.title
                    : e.type === 'edge.added'
                      ? e.payload.from + ' → ' + e.payload.to
                      : e.type === 'session.finished'
                        ? e.payload.summary
                        : info.id
            return (
              <button
                key={e.seq}
                aria-current={Number(e.seq) === index}
                onClick={() => seek(Number(e.seq))}
              >
                <code>#{e.seq}</code>
                <info.icon />
                <span>{info.name}</span>
                <b>{label}</b>
              </button>
            )
          })}
        </div>
      )}
    </section>
  )
}

export function Workbench({ context, snapshot, message, navigation, account }: WorkbenchProps) {
  const [view, setView] = useState<View>('tree')
  const [nearby, setNearby] = useState(false)
  const [paused, setPaused] = useState<Frame>()
  const [selected, setSelected] = useState<string>()
  const [relation, setRelation] = useState<string>()
  const [collapsed, setCollapsed] = useState(new Set<string>())
  const [drawer, setDrawer] = useState(false)
  const [expanded, setExpanded] = useState(() => window.innerWidth > 620 && window.innerHeight > 620)
  const [hideNav, setHideNav] = useState(false)
  const [help, setHelp] = useState(false)
  const [panel, setPanel] = useState<Insight>()
  const [focus, setFocus] = useState<GraphFocus>()
  const request = useRef(0)
  const live = useRef(snapshot)
  useLayoutEffect(() => {
    live.current = snapshot
  }, [snapshot])
  const graph = snapshot && (paused?.graph ?? snapshot.graph)
  const nodes = graph?.nodes
  const edges = graph?.edges
  const events = paused?.events ?? snapshot?.events ?? empty
  const visible = useMemo(
    () => graph && visibleGraph(graph, view, collapsed),
    [nodes, edges, view, collapsed],
  )
  const node =
    visible?.nodes.find((n) => n.id === selected) ??
    visible?.nodes.find((n) => n.kind === 'feature') ??
    visible?.nodes[0]
  const edge = relation ? visible?.edges.find((e) => e.source_seq === relation) : undefined
  const anchor = view === 'calls' && nearby ? node?.id : undefined
  const displayed = useMemo(() => {
    if (!anchor || !visible) return visible
    const links = visible.edges.filter((e) => e.from === anchor || e.to === anchor)
    const ids = new Set(links.flatMap((e) => [e.from, e.to]))
    return { nodes: visible.nodes.filter((n) => ids.has(n.id)), edges: links }
  }, [visible, anchor])
  const childrenOf = useMemo(() => {
    const map = new Map<string, TraceNode[]>()
    nodes?.forEach((n) => {
      if (n.parent_id) {
        if (!map.has(n.parent_id)) map.set(n.parent_id, [])
        map.get(n.parent_id)!.push(n)
      }
    })
    return map
  }, [nodes])
  useEffect(() => {
    function key(e: KeyboardEvent) {
      if (e.key !== 'Escape' || document.querySelector('dialog[open]')) return
      setDrawer(false)
      setPanel(undefined)
    }
    window.addEventListener('keydown', key)
    return () => window.removeEventListener('keydown', key)
  }, [])
  function showInspector() {
    playback.pause()
    setExpanded(true)
    setDrawer(false)
  }
  function select(n: TraceNode) {
    setSelected(n.id)
    setRelation(undefined)
    setFocus(undefined)
    showInspector()
    if (!visible?.nodes.includes(n)) {
      setView('tree')
      setNearby(false)
      setCollapsed(new Set())
    }
  }
  function locate(n: TraceNode) {
    select(n)
    setFocus({ id: n.id, requestId: ++request.current })
  }
  function selectEdge(e: TraceEdge) {
    setSelected(e.from)
    setRelation(e.source_seq)
    showInspector()
  }
  function toggle(id: string) {
    const next = new Set(collapsed)
    if (next.has(id)) next.delete(id)
    else {
      next.add(id)
      setSelected(id)
      setRelation(undefined)
    }
    setCollapsed(next)
  }
  function switchView(to: View) {
    setView(to)
    setNearby(false)
    setRelation(undefined)
    setFocus(undefined)
  }
  function openSource(id: string) {
    const n = nodes?.find((item) => item.id === id)
    if (!n) return
    select(n)
    showPanel(context.api && graph?.revision_sha && n.kind === 'file' ? 'agent' : 'facts', n.id)
  }
  const seek = useCallback(
    (index: number | null) => {
      const current = live.current
      if (!current) return
      // A replay step can change the set of legal source locations.
      setPanel(undefined)
      setRelation(undefined)
      if (index === null) {
        setPaused(undefined)
        return
      }
      const event = current.events[index - 1]
      if (!event) return
      // A paused frame is immutable. Incoming SSE batches only advance the live watermark.
      const past = current.events.slice(0, index)
      const { revision_sha, import_job_id } = current.graph
      setPaused({
        position: index,
        events: past,
        graph: { ...project(past), revision_sha, import_job_id },
      })
      setSelected(eventInfo(event).id)
      if (event.type === 'edge.added' && view === 'calls') setRelation(event.seq)
    },
    [view],
  )
  const title = nodes?.[0]?.label
  const showDetails = !!panel && !!node
  const time = {
    events: snapshot?.events ?? empty,
    latest: Number(snapshot?.graph.as_of_seq ?? 0),
    position: paused?.position ?? null,
  }
  const playback = usePlayback({ ...time, onSeek: seek })
  const activity = snapshot && panel !== 'agent' && mapActivity(snapshot, playback.playing, !!paused)
  function center(id: string, onlyIfClipped = false) {
    setFocus({
      id,
      requestId: ++request.current,
      pair: edge?.from === id ? edge.to : undefined,
      onlyIfClipped,
    })
  }
  function showPanel(mode?: Insight, id = node?.id) {
    playback.pause()
    setDrawer(false)
    setPanel(mode)
    if (mode && !panel && id) center(id, true)
  }
  function locateActive() {
    if (!node) return
    if (window.innerWidth <= 800) setPanel(undefined)
    center(node.id)
  }
  return (
    <div
      className={
        'shell ' +
        (showDetails ? 'with-insight ' : '') +
        (hideNav ? 'no-nav ' : '') +
        (drawer ? 'drawer-nav' : '')
      }
    >
      <header>
        <button
          title="执行列表"
          className="menu"
          onClick={() => {
            if (window.innerWidth <= 1040 || (showDetails && window.innerWidth <= 1260))
              setDrawer(!drawer)
            else setHideNav(!hideNav)
          }}
        >
          <PanelLeft />
        </button>
        <a
          className="brand row"
          aria-label="返回项目工作区"
          title="返回项目工作区"
          href={context.api ? route(context.project) : route()}
        >
          <img src="/app/trace.svg" width={24} alt="" />
          <strong>Go-Server</strong>
        </a>
        <button className="connect-link" onClick={() => setHelp(true)}>
          连接 Agent
        </button>
        <b className="task-title" title={title}>
          {title || '执行工作台'}
        </b>
        {graph && (
          <div className="modes" aria-label="地图视图">
            <button aria-pressed={view === 'tree'} onClick={() => switchView('tree')}>
              <Network />
              层级视图
            </button>
            <button aria-pressed={view === 'calls'} onClick={() => switchView('calls')}>
              <GitBranch />
              调用视图
            </button>
          </div>
        )}
        <div className="row push">
          {snapshot && (
            <span
              className={
                'connection ' +
                (context.api ? 'online ' : '') +
                (snapshot.connection === '正在重连' ? 'reconnecting' : '')
              }
            >
              {activity ? <RoseLoader state={activity} /> : <i />}
              {!context.api && playback.playing
                ? '示例回放'
                : !context.api && paused
                  ? '回放暂停'
                  : snapshot.connection}
            </span>
          )}
          {graph && playback.control}
          <button title="使用帮助" onClick={() => setHelp(true)}>
            <CircleHelp />
          </button>
          {account}
        </div>
      </header>
      <button aria-label="关闭面板" className="shade" onClick={() => setDrawer(false)} />
      <aside className="nav">
        {navigation}
        {nodes && (
          <Explorer
            nodes={view === 'calls' && visible?.nodes.length ? visible.nodes : nodes}
            active={edge ? undefined : node?.id}
            select={locate}
          />
        )}
        <div className="session-info">
          <span>
            <Bot size={16} />
            {graph?.agent || '等待 Agent'}
          </span>
          {context.sid && <code title={context.sid}>{context.sid}</code>}
        </div>
      </aside>
      <main>
        {graph && visible && displayed && snapshot ? (
          <>
            <div className="canvas">
              <Suspense
                fallback={
                  <div className="empty-panel">
                    <Loading>正在加载画布…</Loading>
                  </div>
                }
              >
                <Canvas
                  key={anchor ? 'near-' + anchor : view}
                  {...displayed}
                  tools={
                    view === 'calls'
                      ? (visible.edges.length > 2 || nearby) && (
                          <button
                            className="map-scope"
                            title={nearby ? '显示全部关系' : '只看上下游'}
                            aria-label={nearby ? '显示全部关系' : '只看上下游'}
                            aria-pressed={nearby}
                            onClick={() => {
                              setFocus(undefined)
                              setNearby(!nearby)
                            }}
                          >
                            <Focus />
                            <span>{nearby ? '显示全部关系' : '只看上下游'}</span>
                          </button>
                        )
                      : collapsed.size > 0 && (
                          <button title="展开全部" onClick={() => setCollapsed(new Set())}>
                            <ListTree />
                          </button>
                        )
                  }
                  active={node?.id ?? ''}
                  edge={edge?.source_seq}
                  status={graph.status}
                  onOpen={openSource}
                  {...{ view, childrenOf, collapsed, toggle, select, selectEdge, focus }}
                />
              </Suspense>
              {context.api &&
                snapshot.graph.as_of_seq === '1' &&
                snapshot.graph.status === 'running' && (
                  <button className="first-agent" onClick={() => setHelp(true)}>
                    <Cable size={16} />
                    <span>根节点已创建</span>连接 Agent 继续执行
                  </button>
                )}
            </div>
            <EventLog
              events={snapshot.events}
              index={paused?.position ?? snapshot.events.length}
              seek={playback.seek}
            />
            <Timeline {...time} onSeek={playback.seek} error={snapshot.historyError} />
            {node && (
              <Inspector
                key={edge ? 'edge-' + edge.source_seq : 'node'}
                {...{ graph, node, edge, events, context, expanded, panel }}
                toggle={() => setExpanded(!expanded)}
                select={locate}
                setPanel={showPanel}
                locate={locateActive}
              />
            )}
          </>
        ) : (
          <div className="empty-panel">
            {message ? (
              <>
                <Unplug />
                <b>{message}</b>
              </>
            ) : (
              <Loading>正在加载执行图…</Loading>
            )}
            {message && (
              <button className="secondary" onClick={() => setHelp(true)}>
                查看 Agent 接入步骤
              </button>
            )}
          </div>
        )}
      </main>
      {help && <AgentGuide context={context} current={snapshot?.graph} close={() => setHelp(false)} />}
    </div>
  )
}
