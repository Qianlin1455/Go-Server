import {
  Fragment,
  memo,
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from 'react'
import {
  Background,
  BaseEdge,
  Handle,
  MarkerType,
  Position,
  ReactFlow,
  ReactFlowProvider,
  useReactFlow,
  useViewportStore,
  getNodesBounds,
  getViewportForBounds,
  type Edge,
  type EdgeProps,
  type Node,
  type NodeProps,
} from '@xyflow/react'
import { ChevronDown, ChevronRight, Crosshair, Maximize, Minus, Plus, Unplug } from 'lucide-react'
import { actionNames, edgeNames, KindIcon, kinds, lines, nodeState, StatusLabel } from './display'
import type { Status, TraceNode, TraceEdge } from './protocol'
import type { View } from './projection'
import { cardSize, type Direction, type Placement } from './layout'
import { usePositions } from './useLayout'
import type { CallPath } from './callLayout'
import { Loading } from './RoseLoader'

export interface GraphFocus {
  id: string
  requestId: number
  pair?: string
  onlyIfClipped?: boolean
}
interface CanvasProps {
  tools?: ReactNode
  nodes: TraceNode[]
  edges: TraceEdge[]
  status: Status
  active: string
  edge?: string
  view: View
  childrenOf: Map<string, TraceNode[]>
  collapsed: ReadonlySet<string>
  toggle: (id: string) => void
  select: (node: TraceNode) => void
  selectEdge: (edge: TraceEdge) => void
  focus?: GraphFocus
  onOpen?: (id: string) => void
}
type Actions = Pick<CanvasProps, 'select' | 'selectEdge' | 'toggle' | 'onOpen'>
type Card = Node<
  {
    node: TraceNode
    status: Status
    active: boolean
    folded: boolean
    count: number
    direction: Direction
    actions: Actions
  },
  'trace'
>
type Link = Edge<{ edge: TraceEdge; path?: CallPath; emphasized: boolean; shift?: string }>

function cardLabel({ kind, label }: TraceNode) {
  if (kind !== 'symbol' && kind !== 'api') return label
  // Keep the method or next path component together when wrapping a card.
  const parts = label.split(kind === 'symbol' ? /(?<=\.)/ : /(?=\/)/)
  return parts.map((part, i) => (
    <Fragment key={i}>
      {i > 0 && <wbr />}
      {part}
    </Fragment>
  ))
}

const CardNode = memo(function CardNode({ data }: NodeProps<Card>) {
  const { node, active, status, count, folded, actions, direction } = data
  const state = nodeState(node, status)
  const horizontal = direction === 'horizontal'
  return (
    <>
      <Handle type="target" position={horizontal ? Position.Left : Position.Top} />
      <button
        className={'trace-card ' + node.kind}
        aria-pressed={active}
        title={node.label}
        onClick={(e) => {
          if (e.detail < 2) actions.select(node)
        }}
        onDoubleClick={() => actions.onOpen?.(node.id)}
      >
        <span className="meta">
          <KindIcon kind={node.kind} size={17} />
          {kinds[node.kind].name}
          {node.action && <span>{actionNames[node.action]}</span>}
          {state && <StatusLabel status={state} />}
          {node.line_start && <code>{lines(node)}</code>}
        </span>
        <strong>{cardLabel(node)}</strong>
      </button>
      {count > 0 && (
        <button
          className="fold"
          aria-label={(folded ? '展开' : '折叠') + node.label}
          onClick={() => actions.toggle(node.id)}
        >
          {folded ? (
            <>
              <ChevronRight size={13} />
              {count}
            </>
          ) : (
            <ChevronDown size={13} />
          )}
        </button>
      )}
      <Handle type="source" position={horizontal ? Position.Right : Position.Bottom} />
    </>
  )
})
const nodeTypes = { trace: CardNode }
function CallEdge({ data, markerEnd, style, interactionWidth }: EdgeProps<Link>) {
  if (!data?.path) return null
  return (
    <g transform={data.shift}>
      <title>
        {edgeNames[data.edge.kind]} #{data.edge.source_seq}
      </title>
      <BaseEdge
        path={data.path.d}
        markerEnd={markerEnd}
        style={style}
        interactionWidth={interactionWidth}
      />
      <circle cx={data.path.x} cy={data.path.y} r="3" fill={style?.stroke} />
    </g>
  )
}
const edgeTypes = { call: CallEdge }
const fit = { padding: { x: 20, y: 24 }, maxZoom: 1.18 }

function makeCard(p: Placement, data: Card['data'], entering: boolean): Card {
  const horizontal = data.direction === 'horizontal'
  return {
    ...p,
    type: 'trace',
    focusable: false,
    className: data.direction + (entering ? ' incoming' : ''),
    handles: [
      {
        type: 'target',
        position: horizontal ? Position.Left : Position.Top,
        x: horizontal ? 0 : p.width / 2,
        y: horizontal ? p.height / 2 : 0,
        width: 1,
        height: 1,
      },
      {
        type: 'source',
        position: horizontal ? Position.Right : Position.Bottom,
        x: horizontal ? p.width : p.width / 2,
        y: horizontal ? p.height / 2 : p.height,
        width: 1,
        height: 1,
      },
    ],
    data,
  }
}

function makeLink(
  edge: TraceEdge,
  source: string,
  target: string,
  selected: boolean,
  actions: Actions,
  path: CallPath | undefined,
  emphasized: boolean,
  shift?: string,
): Link {
  const call = edge.kind !== 'contains'
  const color = selected ? '#143eae' : emphasized ? '#245edb' : call ? '#6386bd' : '#9ab7df'
  return {
    id: 'e' + edge.source_seq,
    source,
    target,
    selected,
    data: { edge, path, emphasized, shift },
    type: call ? 'call' : 'smoothstep',
    zIndex: selected ? 2 : emphasized ? 1 : 0,
    ariaLabel: edgeNames[edge.kind] + ' #' + edge.source_seq,
    style: {
      stroke: color,
      strokeWidth: selected ? 3 : emphasized ? 2.4 : call ? 1.8 : 1.4,
      strokeDasharray: edge.kind === 'imports' ? '6 4' : undefined,
    },
    markerEnd: path
      ? {
          type: MarkerType.ArrowClosed,
          color,
          width: path.arrowSize,
          height: path.arrowSize,
          markerUnits: 'userSpaceOnUse',
        }
      : undefined,
    interactionWidth: call ? 12 : 16,
    ariaRole: 'button',
    domAttributes: {
      onKeyDown: (event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault()
          actions.selectEdge(edge)
        }
      },
    },
  }
}

// User handlers can close over the newest inspector state without invalidating
// every card and edge. Only committed props become visible to a click.
function useActions(props: Actions) {
  const current = useRef(props)
  useLayoutEffect(() => {
    current.current = props
  })
  return useMemo<Actions>(
    () => ({
      select: (node) => current.current.select(node),
      selectEdge: (edge) => current.current.selectEdge(edge),
      toggle: (id) => current.current.toggle(id),
      onOpen: (id) => current.current.onOpen?.(id),
    }),
    [],
  )
}

interface Scene {
  cards: Card[]
  links: Link[]
  byId: Map<string, Card>
}
function useScene(props: CanvasProps, direction: Direction) {
  const { nodes, edges, view, collapsed, status, active, edge, childrenOf } = props
  const actions = useActions(props)
  const { placements, paths, failed } = usePositions(nodes, edges, view, direction, collapsed)
  const positions = useMemo(() => new Map(placements?.map((p) => [p.id, p])), [placements])
  const committed = useRef<Scene>({ cards: [], links: [], byId: new Map() })
  const scene = useMemo(() => {
    const previous = committed.current
    // Dagre can move the entire component as new callers arrive. Keep the
    // selected card on the same pixel, translating nodes and SVG paths
    // together without touching the user's viewport or zoom level.
    const pin =
      view === 'calls' && (previous.byId.get(active) ?? previous.cards.find((c) => positions.has(c.id)))
    const next = pin && positions.get(pin.id)
    const dx = pin && next ? pin.position.x - next.position.x : 0
    const dy = pin && next ? pin.position.y - next.position.y : 0
    const shift = dx || dy ? 'translate(' + dx + ' ' + dy + ')' : undefined
    // Do not animate a full overview or cards mounted by viewport virtualization.
    const reveal =
      previous.cards.length > 0 && nodes.length <= 100 && nodes.length > previous.cards.length
    const byId = new Map<string, Card>()
    const cards: Card[] = []
    const links: Link[] = []
    let cardsChanged = false
    let linksChanged = false
    for (const node of nodes) {
      const placed = positions.get('n' + node.created_seq)
      // While the worker catches up, a rewind or collapse must not display
      // any node/edge outside the currently visible event prefix.
      if (!placed) continue
      const p = shift
        ? { ...placed, position: { x: placed.position.x + dx, y: placed.position.y + dy } }
        : placed
      const old = previous.byId.get(node.id)
      const folded = collapsed.has(node.id)
      const selected = node.id === active && !edge
      const count = view === 'tree' ? (childrenOf.get(node.id)?.length ?? 0) : 0
      const rootStatus = node.kind === 'root' ? status : 'running'
      const card =
        old &&
        old.data.direction === direction &&
        old.data.node === node &&
        old.data.status === rootStatus &&
        old.position.x === p.position.x &&
        old.position.y === p.position.y &&
        old.data.active === selected &&
        old.data.folded === folded &&
        old.data.count === count
          ? old
          : makeCard(
              p,
              {
                node,
                active: selected,
                status: rootStatus,
                count,
                folded,
                actions,
                direction,
              },
              reveal && !old,
            )
      if (card !== previous.cards[cards.length]) cardsChanged = true
      cards.push(card)
      byId.set(node.id, card)
    }
    for (const item of edges) {
      const source = byId.get(item.from)
      const target = byId.get(item.to)
      if (!source || !target) continue
      const path = paths?.get(item.source_seq)
      if (view === 'calls' && !path) continue
      const old = previous.links[links.length]
      const selected = edge === item.source_seq
      const emphasized = !edge && (item.to === active || (view === 'calls' && item.from === active))
      const link =
        old?.data?.edge === item &&
        old.selected === selected &&
        old.data.path?.d === path?.d &&
        old.data.path?.arrowSize === path?.arrowSize &&
        old.data.shift === shift &&
        old.data.emphasized === emphasized
          ? old
          : makeLink(item, source.id, target.id, selected, actions, path, emphasized, shift)
      if (link !== old) linksChanged = true
      links.push(link)
    }
    cardsChanged ||= cards.length !== previous.cards.length
    linksChanged ||= links.length !== previous.links.length
    if (!cardsChanged && !linksChanged) return previous
    return {
      cards: cardsChanged ? cards : previous.cards,
      links: linksChanged ? links : previous.links,
      byId: cardsChanged ? byId : previous.byId,
    }
  }, [
    positions,
    paths,
    active,
    edge,
    status,
    childrenOf,
    nodes,
    edges,
    collapsed,
    view,
    direction,
    actions,
  ])
  useLayoutEffect(() => {
    committed.current = scene
  }, [scene])
  const onEdgeClick = useCallback(
    (_: unknown, link: Link) => actions.selectEdge(link.data!.edge),
    [actions],
  )
  return { scene, onEdgeClick, failed }
}

const minZoom = 0.01
function Zoom({ active }: { active?: string }) {
  const { getNode, getNodes, getNodesBounds, setViewport, setCenter, zoomIn, zoomOut, zoomTo } =
    useReactFlow()
  const width = useViewportStore((state) => state.width)
  const height = useViewportStore((state) => state.height)
  function fitCurrent() {
    const bounds = getNodesBounds(getNodes())
    void setViewport(getViewportForBounds(bounds, width, height, minZoom, fit.maxZoom, fit.padding))
  }
  const zoom = useViewportStore((state) => Math.round(state.transform[2] * 100))
  return (
    <div className="zoom row">
      <button title="缩小" onClick={() => void zoomOut()}>
        <Minus />
      </button>
      <button title="原始大小" onClick={() => void zoomTo(1)}>
        {zoom}%
      </button>
      <button title="放大" onClick={() => void zoomIn()}>
        <Plus />
      </button>
      <button title="适应画布" onClick={fitCurrent}>
        <Maximize />
      </button>
      <button
        title="定位选中节点"
        disabled={!active}
        onClick={() => {
          const card = active && getNode(active)
          card &&
            void setCenter(card.position.x + card.width! / 2, card.position.y + card.height! / 2, {
              zoom: 1.2,
              duration: 0,
            })
        }}
      >
        <Crosshair />
      </button>
    </div>
  )
}

type Size = { width: number; height: number; narrow: boolean }

// A fresh session often has only a root. Reserve four levels for the first
// feature, API or symbol and file so they can appear without moving the camera.
function openingViewport(cards: Card[], size: Size) {
  const { node, status, direction } = cards[0].data
  if (node.kind !== 'root' || status !== 'running' || cards.length > 3) {
    const bounds = getNodesBounds(cards)
    const all = getViewportForBounds(bounds, size.width, size.height, minZoom, fit.maxZoom, fit.padding)
    if (all.zoom >= 0.76 || cards.length <= 10) return all
    // Compute from all placements before virtualization. At large sizes start
    // at the selected node, keeping the nearest boundary just inside the frame.
    const chosen = cards.find((c) => c.data.active) ?? cards[0]
    const zoom = Math.min(1, Math.max(0.82, (size.width - 40) / (node.kind === 'root' ? 990 : 1096)))
    function pan(length: number, start: number, span: number, focus: number) {
      if (span * zoom <= length - 40) return length / 2 - (start + span / 2) * zoom
      return Math.max(
        length - 20 - (start + span) * zoom,
        Math.min(20 - start * zoom, length / 2 - focus * zoom),
      )
    }
    return {
      zoom,
      x: pan(size.width, bounds.x, bounds.width, chosen.position.x + chosen.width! / 2),
      y: pan(size.height, bounds.y, bounds.height, chosen.position.y + chosen.height! / 2),
    }
  }
  const { width, rootWidth, height, rowGap, rankGap } = cardSize
  const bounds =
    direction === 'horizontal'
      ? {
          x: 0,
          y: -(height + rowGap),
          width: rootWidth + 3 * (width + rankGap),
          height: 3 * height + 2 * rowGap,
        }
      : {
          x: Math.min(...cards.map((card) => card.position.x)),
          y: 0,
          width: (rootWidth - width) / 2 + 2 * width + rowGap,
          height: 4 * height + 3 * rankGap,
        }
  return getViewportForBounds(bounds, size.width, size.height, 0.08, fit.maxZoom, fit.padding)
}

const Surface = memo(function Surface({
  scene,
  onEdgeClick,
  size,
}: Pick<ReturnType<typeof useScene>, 'scene' | 'onEdgeClick'> & { size: Size }) {
  const [opening] = useState(() => openingViewport(scene.cards, size))
  return (
    <ReactFlow
      nodes={scene.cards}
      edges={scene.links}
      nodeTypes={nodeTypes}
      edgeTypes={edgeTypes}
      defaultViewport={opening}
      onlyRenderVisibleElements={scene.cards.length > 100}
      minZoom={minZoom}
      maxZoom={2.3}
      nodesDraggable={false}
      nodesConnectable={false}
      elementsSelectable={false}
      zoomOnDoubleClick={false}
      onEdgeClick={onEdgeClick}
      deleteKeyCode={null}
      attributionPosition="bottom-right"
    >
      <Background color="#d4e2f8" gap={20} size={1} />
    </ReactFlow>
  )
})

function Canvas({
  props,
  size,
  host,
}: {
  props: CanvasProps
  size: Size
  host: RefObject<HTMLDivElement | null>
}) {
  // An explicit side panel can narrow the surface. Keep the same orientation
  // while it opens so selecting a node doesn't rotate the whole map.
  const direction: Direction = size.narrow ? 'vertical' : 'horizontal'
  const { scene, onEdgeClick, failed } = useScene(props, direction)
  const { setViewport, getViewport, viewportInitialized } = useReactFlow()
  const focused = useRef<number | undefined>(undefined)
  const target = props.focus && scene.byId.get(props.focus.id)
  const requestId = props.focus?.requestId
  const center = useEffectEvent((node: Card) => {
    // The drawer and the focus request can commit together. The React Flow
    // viewport may still report its old size until its ResizeObserver runs.
    const element = host.current
    if (!element) return
    const other = (props.focus?.pair && scene.byId.get(props.focus.pair)) || node
    const x = Math.min(node.position.x, other.position.x)
    const y = Math.min(node.position.y, other.position.y)
    const width = Math.max(node.position.x + node.width!, other.position.x + other.width!) - x
    const height = Math.max(node.position.y + node.height!, other.position.y + other.height!) - y
    const camera = getViewport()
    if (
      props.focus?.onlyIfClipped &&
      x * camera.zoom + camera.x >= 12 &&
      y * camera.zoom + camera.y >= 12 &&
      (x + width) * camera.zoom + camera.x <= element.clientWidth - 12 &&
      (y + height) * camera.zoom + camera.y <= element.clientHeight - 12
    )
      return
    void setViewport(
      getViewportForBounds(
        { x, y, width, height },
        element.clientWidth,
        element.clientHeight,
        0.08,
        Math.max(camera.zoom, 0.9),
        { x: 18, y: 36 },
      ),
    )
  })
  useEffect(() => {
    if (!target || !viewportInitialized || requestId === undefined || focused.current === requestId)
      return
    const frame = requestAnimationFrame(() => {
      focused.current = requestId
      center(target)
    })
    return () => cancelAnimationFrame(frame)
  }, [viewportInitialized, target, requestId])
  if (!props.nodes.length)
    return (
      <div className="empty-panel">
        <Unplug />
        <b>尚无调用关系</b>
        <p>等待 Agent 上报 calls 或 imports 连线。回放时可前进到下一条事件。</p>
      </div>
    )
  if (failed)
    return (
      <div className="empty-panel" role="alert">
        调用关系排版失败，请重新打开调用视图。
      </div>
    )
  if (!scene.cards.length)
    return (
      <div className="empty-panel">
        <Loading>正在排列调用关系…</Loading>
      </div>
    )
  return <Surface scene={scene} onEdgeClick={onEdgeClick} size={size} />
}

export default function Flow(props: CanvasProps) {
  const host = useRef<HTMLDivElement>(null)
  const [size, setSize] = useState<Size>()
  useLayoutEffect(() => {
    const element = host.current!
    const resize = () => {
      const { clientWidth: width, clientHeight: height } = element
      const narrow = window.innerWidth < 680
      if (width && height)
        setSize((previous) =>
          previous?.width === width && previous.height === height && previous.narrow === narrow
            ? previous
            : { width, height, narrow },
        )
    }
    resize()
    const observer = new ResizeObserver(resize)
    observer.observe(element)
    return () => observer.disconnect()
  }, [props.view, size?.narrow])
  const active = props.nodes.find((n) => n.id === props.active)
  return (
    <ReactFlowProvider key={props.view + (size?.narrow ? '-narrow' : '')}>
      <div className="map-bar">
        <div className="map-title">
          <strong>{props.view === 'tree' ? '任务地图' : '调用图'}</strong>
          <span className="counts">
            {props.nodes.length} 个节点
            <i />
            {props.edges.length} 条关系
          </span>
        </div>
        {props.view === 'calls' && props.edges.length > 0 && (
          <div className="map-legend">
            {props.edges.some((e) => e.kind === 'calls') && <span>调用</span>}
            {props.edges.some((e) => e.kind === 'imports') && <span className="imports">导入</span>}
          </div>
        )}
        <div className="map-tools">
          {props.tools}
          {active && <Zoom active={'n' + active.created_seq} />}
        </div>
      </div>
      <div ref={host} className="map-surface">
        {size && <Canvas props={props} size={size} host={host} />}
      </div>
    </ReactFlowProvider>
  )
}
