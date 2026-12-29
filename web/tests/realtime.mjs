// Run under Node 24 from web/. All assets use an ephemeral loopback port.
// The page receives real SSE bytes through a synthetic Fetch response. No API or DB.
import { strict as assert } from 'node:assert'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { chromium } from '@playwright/test'
import { build } from 'vite'
import { project } from '../src/projection.ts'

const artifacts = new Map()
if (!process.env.TRACE_BENCH_DIST) {
  const result = await build({ logLevel: 'error', build: { write: false } })
  for (const item of result.output)
    artifacts.set(item.fileName, item.type === 'asset' ? item.source : item.code)
}
const mime = {
  html: 'text/html',
  css: 'text/css',
  js: 'text/javascript',
  woff2: 'font/woff2',
  svg: 'image/svg+xml',
}
const server = createServer((req, res) => {
  const name = req.url.split('?')[0].replace(/^\/app\//, '') || 'index.html'
  if (!/^(index\.html|trace\.svg|assets\/[\w.-]+)$/.test(name)) return res.writeHead(404).end()
  const content =
    name === 'trace.svg'
      ? readFileSync('public/trace.svg')
      : process.env.TRACE_BENCH_DIST
        ? readFileSync(process.env.TRACE_BENCH_DIST + '/' + name)
        : artifacts.get(name)
  res.writeHead(content ? 200 : 404, {
    'Content-Type': mime[name.split('.').at(-1)] || 'application/octet-stream',
  })
  res.end(content)
})
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const origin = 'http://127.0.0.1:' + server.address().port
const browser = await chromium.launch({
  executablePath: process.env.PLAYWRIGHT_EXECUTABLE_PATH || undefined,
})
const sid = '5321e9ce-2736-4700-95da-e98785792be0'
const count = 120
const sample = JSON.parse(
  execFileSync('go', ['run', 'tests/go-reference.go', String(5000 + count + 1)], {
    encoding: 'utf8',
    maxBuffer: 8 * 1024 * 1024,
  }),
).map((item, index) => ({ ...item, seq: String(index + 1) }))
try {
  console.log('Chromium', browser.version())
  for (const start of process.argv.length > 2 ? process.argv.slice(2).map(Number) : [100, 1000, 5000]) {
    const page = await browser.newPage({ viewport: { width: 1440, height: 920 } })
    const errors = []
    page.on('pageerror', (error) => errors.push(error.message))
    const history = sample.slice(0, start)
    const graph = project(history)
    await page.route('**/api/v1/**', async (route) => {
      const url = new URL(route.request().url())
      const ok = (data) => route.fulfill({ json: { code: 'SUCCESS', data } })
      if (url.pathname.endsWith('/login')) return ok({ access_token: 'memory' })
      if (url.pathname.endsWith('/projects')) return ok([{ id: 1, name: 'Benchmark' }])
      if (url.pathname.endsWith('/trace-sessions'))
        return ok({
          sessions: [
            {
              id: sid,
              title: 'Benchmark',
              project_id: '1',
              agent: 'bench',
              status: 'running',
              last_seq: String(start),
            },
          ],
        })
      if (url.pathname.endsWith('/graph')) return ok(graph)
      if (url.pathname.endsWith('/events')) {
        const after = Number(url.searchParams.get('after_seq'))
        return ok({
          events: history.slice(after, after + 200),
          last_seq: String(start),
          has_more: after + 200 < start,
          status: 'running',
        })
      }
      return route.abort()
    })
    await page.addInitScript(() => {
      const native = window.fetch
      window.fetch = (url, init) => {
        if (!String(url).includes('/stream?')) return native(url, init)
        const stream = new ReadableStream({
          start(controller) {
            window.addTrace = (bytes) => controller.enqueue(bytes)
          },
        })
        return Promise.resolve(
          new Response(stream, { headers: { 'Content-Type': 'text/event-stream' } }),
        )
      }
    })
    await page.goto(origin + '/app/#/projects/1/' + sid)
    await page.getByLabel('邮箱').fill('test@example.invalid')
    await page.getByLabel('密码').fill('benchmark')
    await page.getByRole('button', { name: '登录' }).click()
    await page.waitForFunction(
      () =>
        window.addTrace &&
        document.querySelector('.timeline input:enabled') &&
        document.querySelector('.trace-card'),
    )
    await page.waitForTimeout(300)
    const result = await page.evaluate(
      async (events) => {
        const chunks = events.map((e) =>
          new TextEncoder().encode(
            'event: trace\nid: ' + e.seq + '\ndata: ' + JSON.stringify(e) + '\n\n',
          ),
        )
        const current = () => Number(document.querySelector('.timeline input').value)
        const transform = () => document.querySelector('.react-flow__viewport').style.transform
        const previous = transform()
        const end = current() + chunks.length
        const frames = []
        let frameTime = 0
        let updates = 0
        const observe = new MutationObserver(() => updates++)
        observe.observe(document.querySelector('.timeline input'), {
          attributes: true,
          attributeFilter: ['value'],
        })
        let sent = 0
        const begin = performance.now()
        await new Promise((resolve, reject) => {
          const expired = setTimeout(() => reject(new Error('Trace benchmark timed out')), 90000)
          function onFrame(time) {
            if (frameTime) frames.push(time - frameTime)
            frameTime = time
            if (current() === end) {
              clearTimeout(expired)
              requestAnimationFrame(resolve)
            } else requestAnimationFrame(onFrame)
          }
          requestAnimationFrame(onFrame)
          function write() {
            const elapsed = performance.now() - begin
            while (sent < chunks.length && elapsed >= sent * 10) window.addTrace(chunks[sent++])
            if (sent < chunks.length) setTimeout(write, Math.max(1, sent * 10 - elapsed))
          }
          write()
        })
        observe.disconnect()
        const duration = performance.now() - begin
        frames.sort((a, b) => a - b)
        return {
          cursor: current(),
          viewportStable: previous === transform(),
          durationMs: Math.round(duration),
          frames: frames.length,
          longFrames: frames.filter((ms) => ms > 50).length,
          p95Ms: +(frames[Math.ceil(frames.length * 0.95) - 1] ?? 0).toFixed(1),
          maxMs: +(frames.at(-1) ?? 0).toFixed(1),
          updates,
        }
      },
      sample.slice(start, start + count),
    )
    assert.equal(result.cursor, start + count)
    assert(result.viewportStable)
    assert.deepEqual(errors, [])
    console.log(JSON.stringify({ start, count, ...result }))
    await page.close()
  }
} finally {
  await browser.close()
  server.close()
}
