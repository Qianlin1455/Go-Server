import { useEffect, useRef, useState, useMemo } from 'react'
import { BookOpen, CornerDownLeft, GitCommitHorizontal } from 'lucide-react'
import { ApiError, errorText } from './api'
import { filesInBranch, lines } from './display'
import type { Context } from './Inspector'
import { NodeChat } from './NodeChat'
import { Loading } from './RoseLoader'
import type { Graph } from './protocol'

const messages = {
  available: '可查看快照',
  unbound: '执行未绑定快照。',
  file_missing: '此文件不在绑定的快照里，仅显示上报位置。',
  out_of_range: '上报的行号超出该版本文件范围。',
  choose_file: '请选择一个文件查看对应快照。',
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
interface SourceProps {
  context: Context
  graph: Graph
  target: string
}

export function Source({ context, graph, target }: SourceProps) {
  const [selected, setSelected] = useState(target)
  const [source, setSource] = useState<Location>()
  const [file, setFile] = useState<SourceFile>()
  const [error, setError] = useState('')
  const [retry, setRetry] = useState(0)
  const endpoint = context.path + '/nodes/' + encodeURIComponent(selected)
  const api = context.api!
  const ids = useMemo(
    () => new Set(graph.nodes.filter((n) => n.kind === 'file').map((n) => n.id)),
    [graph.nodes],
  )
  const choices = useMemo(() => {
    if (source?.status === 'choose_file') return source.candidates.filter((c) => ids.has(c.node_id))
    if (source?.status !== 'no_location') return []
    // A feature can contain symbols instead of direct file children. Require an
    // explicit file choice, then ask the server to validate that node as usual.
    return filesInBranch(graph.nodes, selected).flatMap((n) =>
      n.id !== selected && n.path && n.line_start
        ? [{ node_id: n.id, path: n.path, line_start: n.line_start, line_end: n.line_end }]
        : [],
    )
  }, [graph.nodes, ids, selected, source])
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
    <div className="source-dialog">
      <div className="row origin">
        <GitCommitHorizontal size={16} />
        <code title={graph.revision_sha}>{graph.revision_sha?.slice(0, 8)}</code>
        <span>导入 #{graph.import_job_id}</span>
        <span>只读快照 · 本地改动未核对</span>
      </div>
      {error ? (
        <p role="alert">
          {error} <button onClick={() => setRetry(retry + 1)}>重试</button>
        </p>
      ) : !source ? (
        <p>
          <Loading>正在定位文件…</Loading>
        </p>
      ) : (
        <>
          {choices.length > 0 && (
            <>
              <p>
                <Loading state="waiting">
                  {source.status === 'no_location'
                    ? '此节点没有直接关联的源码。请选择下级节点中的文件。'
                    : messages.choose_file}
                </Loading>
              </p>
              {choices.map((c) => (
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
              <p>
                <Loading>读取源码中…</Loading>
              </p>
            )
          ) : (
            !choices.length && (
              <p>
                {source.status === 'choose_file'
                  ? '当前回放位置还没有对应文件。'
                  : messages[source.status]}
              </p>
            )
          )}
        </>
      )}
    </div>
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
  const code = useRef<HTMLPreElement>(null)
  const contents = useMemo(() => file.content.split(/\r\n|\n|\r/), [file.content])
  const start = Math.max(1, selection.line_start - 6)
  const end = Math.min(contents.length, selection.line_end + 6)
  useEffect(() => {
    const element = code.current!
    // A verified chunk can span the whole file. Keep the chunk boundaries
    // intact, but bring the lines that intersect the reported node into view.
    const highlight =
      element.querySelector<HTMLElement>('mark[data-reported]') ?? element.querySelector('mark')
    if (highlight) element.scrollTop = highlight.offsetTop - Math.min(70, element.clientHeight / 3)
    element.scrollLeft = 0
    if (selection !== source) element.scrollIntoView({ block: 'nearest' })
  }, [selection, source])
  return (
    <div className="source-split">
      <section className="code-area">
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
              <mark
                key={number}
                data-reported={
                  (selection !== source && number >= source.line_start && number <= source.line_end) ||
                  undefined
                }
              >
                {row}
              </mark>
            ) : (
              <div key={number}>{row}</div>
            )
          })}
        </pre>
        <details className="hash">
          <summary>文件 SHA-256</summary>
          <code>{file.content_sha256}</code>
        </details>
      </section>
      <NodeChat
        api={context.api!}
        endpoint={endpoint}
        source={source}
        file={file}
        lineCount={contents.length}
        locate={(citation) => setSelection({ ...citation })}
      />
    </div>
  )
}
