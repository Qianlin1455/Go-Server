import { useMemo, useState } from 'react'
import { positionNodes } from './layout'
import {
  Background,
  Handle,
  MarkerType,
  Position,
  ReactFlow,
  ReactFlowProvider,
  useReactFlow,
  type Edge,
  type Node,
  type NodeProps,
} from '@xyflow/react'
import { ChevronDown, ChevronRight, Crosshair, Maximize, Minus, Plus, Unplug } from 'lucide-react'
import { actionNames, edgeNames, KindIcon, kinds, lines, nodeState, StatusLabel } from './display'
import type { Status, TraceNode, TraceEdge } from './protocol'
import type { View } from './projection'

interface CanvasProps {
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
}
type Card = Node<
  {
    node: TraceNode
    status: Status
    active: boolean
    folded: boolean
    count: number
    toggle: CanvasProps['toggle']
    select: CanvasProps['select']
  },
  'trace'
>

function CardNode({ data }: NodeProps<Card>) {
  const { node, active, status, count, folded, select, toggle } = data
  const state = nodeState(node, status)
  return (
    <>
      <Handle type="target" position={Position.Top} />
      <button
        className={'trace-card ' + node.kind}
        aria-pressed={active}
        title={node.label}
        onClick={() => select(node)}
      >
        <span className="meta">
          <KindIcon kind={node.kind} size={17} />
          {kinds[node.kind].name}
          {node.action && <span>{actionNames[node.action]}</span>}
          {state && <StatusLabel status={state} />}
          {node.line_start && <code>{lines(node)}</code>}
        </span>
        <strong>{node.label}</strong>
      </button>
      {count > 0 && (
        <button
          className="fold"
          aria-label={(folded ? '展开' : '折叠') + node.label}
          onClick={() => toggle(node.id)}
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
      <Handle type="source" position={Position.Bottom} />
    </>
  )
}
const nodeTypes = { trace: CardNode }

const fit = { padding: 0.13, maxZoom: 1.18 }
export default function Flow(props: CanvasProps) {
  return (
    <ReactFlowProvider key={props.view}>
      <Canvas {...props} />
    </ReactFlowProvider>
  )
}
function Canvas({
  nodes,
  edges,
  status,
  active,
  edge: activeEdge,
  view,
  collapsed,
  childrenOf,
  toggle,
  select,
  selectEdge,
}: CanvasProps) {
  const { fitView, zoomIn, zoomOut, zoomTo } = useReactFlow()
  const [zoom, setZoom] = useState(100)
  // Within a session a sequence identifies an immutable node/edge. An additional
  // check or status change must not rerun Dagre over thousands of existing nodes.
  const structure =
    nodes.map((n) => n.created_seq).join(',') + '|' + edges.map((e) => e.source_seq).join(',')
  const positions = useMemo(() => positionNodes(nodes, edges), [structure])
  const ids = new Map(nodes.map((node, i) => [node.id, positions[i].id]))
  const cards: Card[] = nodes.map((node, i) => ({
    ...positions[i],
    type: 'trace',
    focusable: false,
    handles: [
      { type: 'target', position: Position.Top, x: positions[i].width / 2, y: 0, width: 1, height: 1 },
      {
        type: 'source',
        position: Position.Bottom,
        x: positions[i].width / 2,
        y: positions[i].height,
        width: 1,
        height: 1,
      },
    ],
    data: {
      node,
      active: node.id === active && !activeEdge,
      status,
      folded: collapsed.has(node.id),
      count: view === 'tree' ? (childrenOf.get(node.id)?.length ?? 0) : 0,
      toggle,
      select,
    },
  }))
  const links: Edge[] = edges.map((edge) => {
    const selected = activeEdge === edge.source_seq
    const color = selected ? '#1345cc' : view === 'calls' ? '#346ced' : '#899fbe'
    return {
      id: 'e' + edge.source_seq,
      source: ids.get(edge.from)!,
      target: ids.get(edge.to)!,
      type: view === 'calls' ? 'default' : 'smoothstep',
      ariaLabel: edgeNames[edge.kind] + ' #' + edge.source_seq,
      label: view === 'calls' ? edgeNames[edge.kind] + '  #' + edge.source_seq : undefined,
      labelStyle: { fill: color, fontSize: 13, fontWeight: 600 },
      labelBgPadding: [9, 5],
      labelBgBorderRadius: 5,
      labelBgStyle: { fill: '#eef4ff', stroke: '#abc5fb' },
      style: { stroke: color, strokeWidth: selected ? 3 : view === 'calls' ? 2 : 1.5 },
      markerEnd:
        view === 'calls' ? { type: MarkerType.ArrowClosed, color, width: 18, height: 18 } : undefined,
      interactionWidth: 23,
      ariaRole: 'button',
      domAttributes: {
        onKeyDown: (event) => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault()
            selectEdge(edge)
          }
        },
      },
    }
  })

  if (!nodes.length)
    return (
      <div className="empty-panel">
        <Unplug />
        <b>尚无调用关系</b>
        <p>等待 Agent 上报 calls 或 imports 连线。回放时可前进到下一条事件。</p>
      </div>
    )
  return (
    <>
      <ReactFlow
        nodes={cards}
        edges={links}
        nodeTypes={nodeTypes}
        fitView
        fitViewOptions={fit}
        onlyRenderVisibleElements={nodes.length > 100}
        minZoom={0.08}
        maxZoom={2.3}
        nodesDraggable={false}
        nodesConnectable={false}
        elementsSelectable={false}
        onEdgeClick={(_, edge) => selectEdge(edges.find((e) => 'e' + e.source_seq === edge.id)!)}
        onMove={(_, vp) => setZoom(Math.round(vp.zoom * 100))}
        deleteKeyCode={null}
        attributionPosition="bottom-right"
      >
        <Background color="#cbd5e5" gap={19} size={1.15} />
      </ReactFlow>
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
        <button title="适应画布" onClick={() => void fitView(fit)}>
          <Maximize />
        </button>
        <button
          title="定位选中节点"
          disabled={!ids.has(active)}
          onClick={() => void fitView({ nodes: [{ id: ids.get(active)! }], maxZoom: 1.2 })}
        >
          <Crosshair />
        </button>
      </div>
    </>
  )
}
