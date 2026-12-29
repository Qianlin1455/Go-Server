import { useLayoutEffect, useRef, type ReactNode } from 'react'
import { drawRose, RoseMotion, type RoseState } from './rose'

// A single animation clock keeps frames out of React and off the task map.
type Tick = (now: number) => boolean
const active = new Set<Tick>()
let frame = 0
function animate(now: number) {
  for (const tick of active) if (!tick(now)) active.delete(tick)
  frame = active.size ? requestAnimationFrame(animate) : 0
}
function pause(tick: Tick) {
  active.delete(tick)
  if (!active.size && frame) {
    cancelAnimationFrame(frame)
    frame = 0
  }
}

// Mix opaque tones once, so overlapping round line caps don't form dark beads.
function palette(canvas: HTMLCanvasElement) {
  const { backgroundColor, color } = getComputedStyle(canvas)
  const rgb = (css: string) => css.match(/\d+/g)!.slice(0, 3).map(Number)
  const ink = rgb(color),
    surface = rgb(backgroundColor)
  return Array.from(
    { length: 101 },
    (_, i) =>
      'rgb(' + ink.map((n, k) => Math.round(surface[k] + ((n - surface[k]) * i) / 100)).join(',') + ')',
  )
}

// A running session can have many active features. Draw the same tiny rose once
// per animation frame and copy its pixels to every visible status label.
function createBadge(canvas: HTMLCanvasElement) {
  const tile = document.createElement('canvas')
  tile.width = tile.height = 80
  const brush = tile.getContext('2d')!
  const motion = new RoseMotion('working')
  const tones = palette(canvas)
  let previous = -1
  return (ctx: CanvasRenderingContext2D, now: number, reduced: boolean) => {
    if (previous !== now) {
      motion.advance(Math.min(0.05, Math.max(0, now - previous) / 1000), reduced)
      drawRose(brush, motion, tones)
      previous = now
    }
    ctx.clearRect(0, 0, ctx.canvas.width, ctx.canvas.height)
    ctx.drawImage(tile, 0, 0, ctx.canvas.width, ctx.canvas.height)
    return !reduced
  }
}
let paintBadge: ReturnType<typeof createBadge> | undefined

function attach(canvas: HTMLCanvasElement, state: RoseState, badge: boolean) {
  const ctx = canvas.getContext('2d')
  if (!ctx) return
  const motion = badge ? undefined : new RoseMotion(state)
  const tones = badge ? [] : palette(canvas)
  if (badge) paintBadge ??= createBadge(canvas)
  const preference = matchMedia('(prefers-reduced-motion: reduce)')
  let visible = true,
    previous = 0
  const tick: Tick = (now) => {
    if (!motion) return paintBadge!(ctx, now, preference.matches)
    const seconds = previous ? Math.min(0.05, Math.max(0, now - previous) / 1000) : 0
    previous = now
    const running = motion.advance(seconds, preference.matches)
    drawRose(ctx, motion, tones)
    return running
  }
  function refresh() {
    pause(tick)
    previous = 0
    if (!visible || document.hidden) return
    if (tick(performance.now())) {
      active.add(tick)
      if (!frame) frame = requestAnimationFrame(animate)
    }
  }
  const visibility = new IntersectionObserver(([entry]) => {
    visible = entry.isIntersecting
    refresh()
  })
  visibility.observe(canvas)
  preference.addEventListener('change', refresh)
  document.addEventListener('visibilitychange', refresh)
  refresh()
  return {
    change(next: RoseState) {
      if (!motion || next === motion.state) return
      motion.change(next)
      refresh()
    },
    close() {
      pause(tick)
      visibility.disconnect()
      preference.removeEventListener('change', refresh)
      document.removeEventListener('visibilitychange', refresh)
    },
  }
}

export function RoseLoader({ state, badge = false }: { state: RoseState; badge?: boolean }) {
  const canvas = useRef<HTMLCanvasElement>(null)
  const player = useRef<ReturnType<typeof attach>>(undefined)
  useLayoutEffect(() => {
    player.current = attach(canvas.current!, state, badge)
    return () => player.current?.close()
  }, [badge])
  useLayoutEffect(() => player.current?.change(state), [state])
  return (
    <canvas
      ref={canvas}
      className="rose"
      data-state={state}
      width={badge ? 80 : 96}
      height={badge ? 80 : 96}
      aria-hidden="true"
    />
  )
}

export function RunningRose() {
  return <RoseLoader state="working" badge />
}

export function Loading({ children, state = 'working' }: { children: ReactNode; state?: RoseState }) {
  return (
    <span className="loading" role="status" aria-live="polite">
      <RoseLoader state={state} />
      {children}
    </span>
  )
}
