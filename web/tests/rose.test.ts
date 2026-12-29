import { expect, it } from 'vitest'
import { RoseMotion, samples, tracks } from '../src/rose'

it.each([
  ['thinking', 3, 60],
  ['working', 5, 96],
  ['waiting', 4, 26],
] as const)('draws a single closed %s track with nearly equal arc steps', (mode, petals, speed) => {
  const { xy, length } = tracks[mode]
  expect(xy).toHaveLength(2 * 240)
  let peaks = 0
  for (let i = 0; i < xy.length; i += 2) {
    const r = Math.hypot(xy[i], xy[i + 1])
    if (r > 25.99) peaks++
    expect(r + 5.2 / 2).toBeLessThan(32)
    const j = (i + 2) % xy.length
    const chord = Math.hypot(xy[i] - xy[j], xy[i + 1] - xy[j + 1])
    expect((chord * samples) / length).toBeGreaterThan(0.96)
    expect((chord * samples) / length).toBeLessThan(1.01)
  }
  expect(peaks).toBe(petals)
  const motion = new RoseMotion(mode)
  for (let i = 0; i < 60; i++) motion.advance(1 / 60, false)
  expect(motion.phase * length).toBeCloseTo(speed)
})

it('continues an interrupted morph from the displayed shape without moving the tip', () => {
  const motion = new RoseMotion('thinking')
  motion.advance(0.1, false)
  motion.change('working')
  motion.advance(0.12, false)
  const intermediate = motion.path.xy.slice()
  const phase = motion.phase
  expect(intermediate).not.toEqual(tracks.thinking.xy)
  expect(intermediate).not.toEqual(tracks.working.xy)
  motion.change('waiting')
  motion.advance(0, false)
  expect(motion.phase).toBe(phase)
  expect(motion.path.xy).toEqual(intermediate)
  motion.advance(0.52, false)
  expect(motion.path.xy).toEqual(tracks.waiting.xy)
})

it('settles both marks and skips all motion for reduced motion users', () => {
  for (const end of ['done', 'error'] as const) {
    const motion = new RoseMotion('working')
    motion.change(end)
    expect(motion.advance(0.12, false)).toBe(true)
    expect(motion.opacity).toBeCloseTo(0.5)
    expect(motion.advance(0.9, false)).toBe(false)
    expect(motion.opacity).toBe(0)
    motion.change('thinking')
    expect(motion.advance(0.24, false)).toBe(true)
    expect(motion.opacity).toBe(1)
    motion.change('waiting')
    expect(motion.advance(0, true)).toBe(false)
    expect(motion.path.xy).toEqual(tracks.waiting.xy)
    expect(motion.phase).toBe(0)
    expect(motion.rotation).toBe(0)
    motion.change(end)
    expect(motion.advance(0, true)).toBe(false)
    expect(motion.opacity).toBe(0)
  }
})
