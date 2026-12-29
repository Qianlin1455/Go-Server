import { lazy, Suspense, useEffect, useMemo, useState, type ReactNode } from 'react'
import {
  Bot,
  CircleHelp,
  GitBranch,
  ListTree,
  Network,
  PanelLeft,
  PanelRight,
  Search,
  X,
} from 'lucide-react'
import { Inspector, type Context } from './Inspector'
import { Timeline } from './Timeline'
import { eventInfo, KindIcon } from './display'
import { project, visibleGraph, type View } from './projection'
import type { TraceEdge, TraceNode } from './protocol'
import type { Snapshot } from './feed'
const Canvas = lazy(() => import('./Canvas'))

interface WorkbenchProps {
  context: Context
  snapshot?: Snapshot
  message?: string
  navigation: ReactNode
  account: ReactNode
}
export function Workbench({ context, snapshot, message, navigation, account }: WorkbenchProps) {
  const [view, setView] = useState<View>('tree')
  const [position, setPosition] = useState<number | null>(null)
  const [selected, setSelected] = useState<string>()
  const [relation, setRelation] = useState<string>()
  const [collapsed, setCollapsed] = useState(new Set<string>())
  const [query, setQuery] = useState('')
  const [drawer, setDrawer] = useState<'nav' | 'inspect' | ''>('')
  const [hidden, setHidden] = useState(false)
  const [hideNav, setHideNav] = useState(false)
  const [help, setHelp] = useState(false)
  const live = snapshot?.graph
  const history = snapshot?.events
  const events = useMemo(
    () => (position !== null ? history?.slice(0, position) : history),
    [history, position],
  )
  const graph = useMemo(() => {
    if (!live || !events || position === null) return live
    return { ...project(events), revision_sha: live.revision_sha, import_job_id: live.import_job_id }
  }, [live, events, position])
  const visible = useMemo(() => graph && visibleGraph(graph, view, collapsed), [graph, view, collapsed])
  const node =
    visible?.nodes.find((n) => n.id === selected) ||
    visible?.nodes.find((n) => n.kind === 'feature') ||
    visible?.nodes[0]
  const edge = visible?.edges.find((e) => e.source_seq === relation)
  const childrenOf = useMemo(() => {
    const map = new Map<string, TraceNode[]>()
    graph?.nodes.forEach((n) => {
      if (!n.parent_id) return
      if (!map.has(n.parent_id)) map.set(n.parent_id, [])
      map.get(n.parent_id)!.push(n)
    })
    return map
  }, [graph])
  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        setDrawer('')
        setHelp(false)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  function select(n: TraceNode) {
    setSelected(n.id)
    setRelation(undefined)
    setHidden(false)
    setDrawer('inspect')
    if (!visible?.nodes.includes(n)) {
      setView('tree')
      setCollapsed(new Set())
    }
  }
  function selectEdge(e: TraceEdge) {
    setSelected(e.from)
    setRelation(e.source_seq)
    setHidden(false)
    setDrawer('inspect')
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
  function seek(index: number | null) {
    setPosition(index)
    setRelation(undefined)
    if (index !== null && history) {
      const event = history[index - 1]
      setSelected(eventInfo(event).id)
      if (event.type === 'edge.added' && view === 'calls') setRelation(event.seq)
    }
  }
  const matches = graph?.nodes.filter((n) =>
    (n.label + ' ' + (n.path || '')).toLowerCase().includes(query.trim().toLowerCase()),
  )
  const showDetails = !hidden && !!node
  return (
    <div
      className={
        'shell ' + (showDetails ? '' : 'no-detail ') + (hideNav ? 'no-nav ' : '') + 'drawer-' + drawer
      }
    >
      <header>
        <button
          title="执行列表"
          className="menu"
          onClick={() => {
            setDrawer('nav')
            setHideNav(!hideNav)
          }}
        >
          <PanelLeft />
        </button>
        <img src="/app/trace.svg" width={30} alt="" />
        <strong>Go-Server</strong>
        <span className="breadcrumb">执行工作台</span>
        <div className="push row">
          {snapshot && (
            <span className={'connection ' + (context.api ? 'online' : '')}>
              <i />
              {snapshot.connection}
            </span>
          )}
          <button title="使用帮助" onClick={() => setHelp(true)}>
            <CircleHelp />
          </button>
          {account}
        </div>
      </header>
      <button aria-label="关闭面板" className="shade" onClick={() => setDrawer('')} />
      <aside className="nav">
        {navigation}
        {graph && (
          <section className="explorer">
            <div className="row section-heading">
              <b>节点索引</b>
              <span>{graph.nodes.length}</span>
            </div>
            <label className="search">
              <Search size={15} />
              <input
                placeholder="查找节点或路径"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
            </label>
            <div className="node-list">
              {matches?.map((n) => (
                <button
                  key={n.id}
                  className="row"
                  title={n.label}
                  aria-pressed={!edge && n.id === node?.id}
                  onClick={() => select(n)}
                >
                  <KindIcon kind={n.kind} />
                  <span>{n.label}</span>
                  <code>#{n.created_seq}</code>
                </button>
              ))}
              {!matches?.length && <p>没有匹配的节点</p>}
            </div>
          </section>
        )}
        {context.sid && graph && (
          <div className="session-info">
            <span>
              <Bot size={16} />
              {graph.agent}
            </span>
            <code title={context.sid}>{context.sid}</code>
          </div>
        )}
      </aside>
      <main>
        {graph && visible && snapshot ? (
          <>
            <div className="toolbar row">
              <div className="modes">
                <button
                  aria-pressed={view === 'tree'}
                  onClick={() => {
                    setView('tree')
                    setRelation(undefined)
                  }}
                >
                  <Network />
                  层级视图
                </button>
                <button
                  aria-pressed={view === 'calls'}
                  onClick={() => {
                    setView('calls')
                    setRelation(undefined)
                  }}
                >
                  <GitBranch />
                  调用视图
                </button>
              </div>
              <span className="counts">
                {visible.nodes.length} 个节点 <i /> {visible.edges.length} 条关系
              </span>
              <div className="push row">
                {view === 'tree' && collapsed.size > 0 && (
                  <button title="展开全部" onClick={() => setCollapsed(new Set())}>
                    <ListTree />
                  </button>
                )}
                {node && (
                  <button
                    title="节点详情"
                    onClick={() => {
                      setDrawer('inspect')
                      setHidden(false)
                    }}
                  >
                    <PanelRight />
                  </button>
                )}
              </div>
            </div>
            <div className="canvas">
              <Suspense fallback={<div className="empty-panel">正在加载画布…</div>}>
                <Canvas
                  {...visible}
                  active={node?.id ?? ''}
                  edge={edge?.source_seq}
                  status={graph.status}
                  view={view}
                  childrenOf={childrenOf}
                  collapsed={collapsed}
                  toggle={toggle}
                  select={select}
                  selectEdge={selectEdge}
                />
              </Suspense>
            </div>
            <Timeline
              events={snapshot.events}
              latest={Number(snapshot.graph.as_of_seq)}
              position={position}
              onSeek={seek}
              error={snapshot.historyError}
            />
          </>
        ) : (
          <div className="empty-panel">
            <Network />
            <b>{message || '正在加载执行图…'}</b>
          </div>
        )}
      </main>
      {graph && node && (
        <aside className="inspector">
          <Inspector
            key={edge ? 'edge-' + edge.source_seq : 'node-' + node.id}
            graph={graph}
            node={node}
            edge={edge}
            events={events || []}
            select={select}
            close={() => {
              setHidden(true)
              setDrawer('')
            }}
            context={context}
          />
        </aside>
      )}
      {help && (
        <div className="backdrop" onClick={() => setHelp(false)}>
          <div
            role="dialog"
            aria-label="使用帮助"
            className="dialog"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="row">
              <h2>如何查看一次执行</h2>
              <button title="关闭" className="push" onClick={() => setHelp(false)}>
                <X />
              </button>
            </div>
            <p>
              选择项目下的一次执行，点击节点或连线查看来源。层级视图展示归属关系，调用视图展示调用和导入。
            </p>
            <p>
              拖动画布平移，滚轮缩放。点击节点下方的箭头折叠子树。拖动时间轴查看历史，点击「回到最新」继续追踪。
            </p>
            <p>离线示例包含 10 条事件，第 7 条添加了调用关系。示例仅供回放，登录后可查看自己的项目。</p>
          </div>
        </div>
      )}
    </div>
  )
}
