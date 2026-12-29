// Rose family from Vibe Design Tips #031. The curve is parameterized by distance,
// so the bright tip does not accelerate at the intersections of the petals.
export type RoseMode = 'thinking' | 'working' | 'waiting'
export type RoseState = RoseMode | 'done' | 'error'
export const samples = 240
const turn = 2 * Math.PI
const radius = 26
const morphSeconds = 0.52

function rose(k: number, speed: number, spin: number, trail: number, guide: number) {
  // Odd k closes after half a turn. Tracing a full turn would draw every petal twice.
  const sweep = k % 2 ? Math.PI : turn
  const n = samples * 8
  const arc = new Float64Array(n + 1)
  const points = Array.from({ length: n + 1 }, (_, i) => {
    const angle = (sweep * i) / n
    const r = radius * Math.cos(k * angle)
    return { x: r * Math.cos(angle), y: r * Math.sin(angle) }
  })
  for (let i = 1; i <= n; i++) {
    const a = points[i - 1],
      b = points[i]
    arc[i] = arc[i - 1] + Math.hypot(b.x - a.x, b.y - a.y)
  }
  const length = arc[n]
  const xy = new Float32Array(samples * 2)
  for (let i = 0, j = 1; i < samples; i++) {
    const distance = (length * i) / samples
    while (arc[j] < distance) j++
    const t = (distance - arc[j - 1]) / (arc[j] - arc[j - 1])
    const a = points[j - 1],
      b = points[j]
    xy[2 * i] = a.x + (b.x - a.x) * t
    xy[2 * i + 1] = a.y + (b.y - a.y) * t
  }
  return { xy, length, speed, spin, trail, guide }
}

// Precompute once, including the four-petal waiting curve (an even k).
export const tracks = {
  thinking: rose(3, 60, 0, 0.28, 1),
  working: rose(5, 96, 0.9, 0.22, 1),
  waiting: rose(2, 26, 0, 0.42, 0.6),
}
const moving = (s: RoseState): s is RoseMode => s !== 'done' && s !== 'error'
const clamp = (x: number) => Math.min(1, Math.max(0, x))
const lerp = (a: number, b: number, f: number) => (1 - f) * a + f * b

export class RoseMotion {
  state: RoseState
  phase = 0
  rotation = 0
  age = 1
  opacity = 1
  previousMark?: 'done' | 'error'
  path: typeof tracks.thinking
  private start?: Float32Array

  constructor(state: RoseState) {
    this.state = state
    const initial = tracks[moving(state) ? state : 'thinking']
    this.path = { ...initial, xy: initial.xy.slice() }
    if (!moving(state)) this.opacity = 0
  }

  change(next: RoseState) {
    if (next === this.state) return
    this.previousMark = moving(this.state) ? undefined : this.state
    this.state = next
    this.age = 0
    // Snapshot the displayed shape even if a second change interrupts a morph.
    this.start = moving(next) ? this.path.xy.slice() : undefined
  }

  advance(seconds: number, reduced: boolean) {
    this.age = reduced ? 1 : this.age + seconds
    if (!moving(this.state)) {
      this.opacity = 1 - clamp(this.age / 0.24)
      return this.age < (this.state === 'error' ? 0.99 : 0.56)
    }
    this.opacity = this.previousMark ? clamp(this.age / 0.24) : 1
    const dest = tracks[this.state]
    const path = this.path
    if (this.start) {
      const mix = 1 - (1 - clamp(this.age / morphSeconds)) ** 3
      for (let i = 0; i < path.xy.length; i++) path.xy[i] = lerp(this.start[i], dest.xy[i], mix)
      if (mix === 1) this.start = undefined
    }
    const blend = reduced ? 1 : clamp(7 * seconds)
    path.speed = lerp(path.speed, dest.speed, blend)
    path.spin = lerp(path.spin, dest.spin, blend)
    path.length = lerp(path.length, dest.length, blend)
    path.trail = lerp(path.trail, dest.trail, blend)
    path.guide = lerp(path.guide, dest.guide, blend)
    if (reduced) {
      this.rotation = this.phase = 0
      return false
    }
    this.phase = (this.phase + (seconds * path.speed) / path.length) % 1
    this.rotation = (this.rotation + seconds * path.spin) % turn
    return true
  }
}

type Brush = CanvasRenderingContext2D

function mark(ctx: Brush, error: boolean, age: number) {
  const reveal = clamp((age - 0.14) / 0.42)
  if (!reveal) return
  ctx.lineWidth = 4.8
  ctx.beginPath()
  if (error) {
    const t = age - 0.56
    if (t > 0 && t < 0.43) ctx.translate(1.6 * Math.sin(7 * turn * t) * Math.exp(-7 * t), 0)
    const d = 22 * Math.min(1, 2 * reveal)
    ctx.moveTo(-11, -11)
    ctx.lineTo(-11 + d, -11 + d)
    if (reveal > 0.5) {
      ctx.moveTo(11, -11)
      ctx.lineTo(11 - (44 * reveal - 22), -11 + (44 * reveal - 22))
    }
  } else {
    ctx.setLineDash([44 * reveal, 48])
    ctx.moveTo(-15, 1)
    ctx.lineTo(-5, 11)
    ctx.lineTo(15, -10)
  }
  ctx.stroke()
}

export function drawRose(ctx: Brush, motion: RoseMotion, tones: string[]) {
  const { path, phase, rotation, opacity, state, age, previousMark } = motion
  const { xy, trail, guide } = path
  ctx.save()
  ctx.scale(ctx.canvas.width / 64, ctx.canvas.height / 64)
  ctx.clearRect(0, 0, 64, 64)
  ctx.translate(32, 32)
  ctx.lineJoin = ctx.lineCap = 'round'
  if (opacity > 0) {
    ctx.save()
    ctx.globalAlpha = opacity
    ctx.rotate(rotation)
    const faint = 0.16 * guide
    ctx.lineWidth = 2.8
    ctx.strokeStyle = tones[Math.round(100 * faint)]
    ctx.beginPath()
    for (let i = 0; i < xy.length; i += 2) ctx.lineTo(xy[i], xy[i + 1])
    ctx.closePath()
    ctx.stroke()
    // Interpolate the endpoints as well as the geometry to avoid discrete steps.
    const pieces = Math.ceil(trail * samples)
    let x = 0,
      y = 0
    for (let i = 0; i <= pieces; i++) {
      const s = i / pieces
      const pos = ((1 + phase - (1 - s) * trail) % 1) * samples
      const a = 2 * Math.floor(pos),
        b = (a + 2) % xy.length
      const u = lerp(xy[a], xy[b], pos % 1),
        v = lerp(xy[a + 1], xy[b + 1], pos % 1)
      if (i) {
        ctx.beginPath()
        ctx.moveTo(x, y)
        ctx.lineTo(u, v)
        ctx.strokeStyle = tones[Math.round(100 * lerp(faint, 1, s ** 1.6))]
        ctx.lineWidth = 2.8 + 2.4 * s ** 1.1
        ctx.stroke()
      }
      x = u
      y = v
    }
    ctx.restore()
  }
  ctx.strokeStyle = tones[100]
  if (!moving(state)) mark(ctx, state === 'error', age)
  else if (previousMark && age < 0.16) {
    ctx.globalAlpha = 1 - age / 0.16
    mark(ctx, previousMark === 'error', 1)
  }
  ctx.restore()
}
