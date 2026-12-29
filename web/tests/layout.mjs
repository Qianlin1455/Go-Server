// Time the same projection and layout functions in Chromium with the Go benchmark input.
// Browser rendering and network requests are intentionally outside both measurements.
import { execFileSync } from 'node:child_process'
import { chromium } from '@playwright/test'
import { createServer } from 'vite'

const server = await createServer({ server: { host: '127.0.0.1', port: 4199, strictPort: true } })
await server.listen()
const browser = await chromium.launch({
  executablePath: process.env.PLAYWRIGHT_EXECUTABLE_PATH || undefined,
})
try {
  console.log('Chromium ' + browser.version())
  const page = await browser.newPage()
  await page.goto('http://127.0.0.1:4199/app/#/demo')
  await page.locator('.trace-card').first().waitFor()
  for (const n of [100, 1000, 5000]) {
    const raw = execFileSync('go', ['run', 'tests/go-reference.go', String(n)], {
      encoding: 'utf8',
      maxBuffer: 8 * 1024 * 1024,
    })
    const samples = await page.evaluate(async (input) => {
      const { project, visibleGraph } = await import('/app/src/projection.ts')
      const { positionNodes } = await import('/app/src/layout.ts')
      const events = input.map((e, index) => ({ ...e, seq: String(index + 1) }))
      const measurements = []
      for (let i = 0; i < 4; i++) {
        const start = performance.now()
        const data = project(events)
        const visible = visibleGraph(data, 'tree', new Set())
        const split = performance.now()
        const positions = positionNodes(visible.nodes, visible.edges)
        const stop = performance.now()
        if (
          positions.length !== visible.nodes.length ||
          positions.some((p) => !Number.isFinite(p.position.x))
        )
          throw Error('Invalid layout')
        if (i)
          measurements.push({
            nodes: positions.length,
            projectionMs: +(split - start).toFixed(1),
            layoutMs: +(stop - split).toFixed(1),
          })
      }
      return measurements
    }, JSON.parse(raw))
    console.log(JSON.stringify({ events: n, samples }))
  }
} finally {
  await browser.close()
  await server.close()
}
