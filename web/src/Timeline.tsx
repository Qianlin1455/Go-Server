import { useEffect, useEffectEvent, useState } from 'react'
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
export function usePlayback({ events, position, latest, onSeek }: TimelineProps) {
  const [playing, setPlaying] = useState(false)
  const current = position ?? latest
  const ready = events.length >= latest && latest > 0
  const atEnd = current >= latest
  // Incoming events change latest and the parent's callback. They must not
  // keep restarting a playback timer while new data is arriving.
  const advance = useEffectEvent(() => {
    if (current + 1 >= latest) {
      setPlaying(false)
      onSeek(null)
    } else onSeek(current + 1)
  })
  useEffect(() => {
    if (!playing || !ready) return
    const timer = setTimeout(advance, 950)
    return () => clearTimeout(timer)
  }, [playing, current, ready])
  function seek(index: number | null) {
    setPlaying(false)
    onSeek(index)
  }
  const control = (
    <button
      className="play-control"
      disabled={!ready}
      aria-label={playing ? '暂停回放' : atEnd ? '从头回放' : '继续回放'}
      title={playing ? '暂停回放' : atEnd ? '从头回放' : '继续回放'}
      onClick={() => {
        if (atEnd) onSeek(1)
        setPlaying(!playing)
      }}
    >
      {playing ? <Pause /> : atEnd ? <RotateCcw /> : <Play />}
      <span>{playing ? '暂停' : atEnd ? '从头回放' : '继续回放'}</span>
    </button>
  )
  return { seek, playing, control, pause: () => setPlaying(false) }
}

export function Timeline({ events, position, latest, onSeek, error }: TimelineProps) {
  const [hover, setHover] = useState<number | null>(null)
  const current = position ?? latest
  const ready = events.length >= latest && latest > 0
  const atEnd = current >= latest
  const preview = events[(hover ?? current) - 1]
  const step = Math.ceil(latest / 10)
  const ticks: TraceEvent[] = []
  if (ready) {
    for (let i = 0; i < latest - 1; i += step) ticks.push(events[i])
    ticks.push(events[latest - 1])
  }
  return (
    <section className="timeline" aria-label="事件时间轴">
      <div className="row">
        <button disabled={!ready || current <= 1} title="上一条事件" onClick={() => onSeek(current - 1)}>
          <SkipBack />
        </button>
        <button disabled={!ready || atEnd} title="下一条事件" onClick={() => onSeek(current + 1)}>
          <SkipForward />
        </button>
        <b>事件时间轴</b>
        <code>
          {current} / {latest}
        </code>
        <span className="event-name">{error || (preview ? eventInfo(preview).name : '读取历史…')}</span>
        {position !== null && (
          <button className="following" onClick={() => onSeek(null)}>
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
          onChange={(e) => onSeek(Number(e.target.value))}
        />
        <div className="ticks">
          {ticks.map((e) => (
            <button
              key={e.seq}
              aria-label={'回放到第 ' + e.seq + ' 条'}
              title={eventInfo(e).name}
              className={Number(e.seq) <= current ? 'past' : ''}
              style={{ left: (latest > 1 ? ((Number(e.seq) - 1) / (latest - 1)) * 100 : 0) + '%' }}
              onClick={() => onSeek(Number(e.seq))}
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
