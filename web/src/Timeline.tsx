import { useEffect, useState } from 'react'
import { ChevronsRight, Pause, Play, RotateCcw, SkipBack, SkipForward } from 'lucide-react'
import type { TraceEvent } from './protocol'
import { eventInfo } from './display'

interface TimelineProps {
  events: TraceEvent[]
  position: number | null
  latest: number
  onSeek: (index: number | null) => void
  error?: string
}
export function Timeline({ events, position, latest, onSeek, error }: TimelineProps) {
  const [playing, setPlaying] = useState(false)
  const [hover, setHover] = useState<number | null>(null)
  const current = position ?? latest
  const ready = events.length >= latest && latest > 0
  const atEnd = current >= latest
  const preview = events[(hover ?? current) - 1]
  useEffect(() => {
    if (!playing || !ready) return
    const timer = setTimeout(() => {
      if (current + 1 >= latest) {
        setPlaying(false)
        onSeek(null)
      } else onSeek(current + 1)
    }, 950)
    return () => clearTimeout(timer)
  }, [playing, current, latest, ready, onSeek])
  function seek(index: number | null) {
    setPlaying(false)
    onSeek(index)
  }
  return (
    <section className="timeline" aria-label="事件时间轴">
      <div className="row">
        <button
          className="play"
          disabled={!ready}
          title={playing ? '暂停回放' : atEnd ? '从头回放' : '继续回放'}
          onClick={() => {
            if (atEnd) onSeek(1)
            setPlaying(!playing)
          }}
        >
          {playing ? <Pause /> : atEnd ? <RotateCcw /> : <Play />}
        </button>
        <button disabled={!ready || current <= 1} title="上一条事件" onClick={() => seek(current - 1)}>
          <SkipBack />
        </button>
        <button disabled={!ready || atEnd} title="下一条事件" onClick={() => seek(current + 1)}>
          <SkipForward />
        </button>
        <b>事件时间轴</b>
        <code>
          {current} / {latest}
        </code>
        <span className="event-name">{error || (preview ? eventInfo(preview).name : '读取历史…')}</span>
        {position !== null && (
          <button className="following" onClick={() => seek(null)}>
            <ChevronsRight />
            回到最新{latest > current ? ' +' + (latest - current) : ''}
          </button>
        )}
      </div>
      <div className="scrubber">
        <input
          aria-label="回放到事件"
          type="range"
          min={1}
          max={latest}
          value={current}
          disabled={!ready || latest < 2}
          style={
            {
              '--progress': (latest > 1 ? ((current - 1) / (latest - 1)) * 100 : 100) + '%',
            } as React.CSSProperties
          }
          onChange={(e) => seek(Number(e.target.value))}
        />
        <div className="ticks">
          {ready &&
            events
              .filter((_, i) => i % Math.ceil(latest / 10) === 0 || i === latest - 1)
              .map((e) => (
                <button
                  key={e.seq}
                  aria-label={'回放到第 ' + e.seq + ' 条'}
                  title={eventInfo(e).name}
                  className={Number(e.seq) <= current ? 'past' : ''}
                  style={{ left: (latest > 1 ? ((Number(e.seq) - 1) / (latest - 1)) * 100 : 0) + '%' }}
                  onClick={() => seek(Number(e.seq))}
                  onMouseEnter={() => setHover(Number(e.seq))}
                  onMouseLeave={() => setHover(null)}
                >
                  {e.seq}
                </button>
              ))}
        </div>
      </div>
    </section>
  )
}
