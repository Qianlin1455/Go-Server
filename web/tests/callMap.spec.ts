import { test, expect, type Page } from '@playwright/test'
import { demoId, type TraceEvent } from '../src/protocol.js'
import { project } from '../src/projection.js'

// The insertion order deliberately interleaves independent call chains.
// A row-major fallback used to draw long return arrows across unrelated nodes.
const names = [
  '请求入口',
  '其他入口',
  '读取缓存',
  '生成摘要',
  '下发任务',
  '解析请求',
  '读取数据',
  '执行检查',
  '写入日志',
  '复核结果',
]
const pairs = [
  [0, 5],
  [1, 4],
  [5, 2],
  [5, 6],
  [2, 3],
  [6, 3],
  [3, 7],
  [0, 7],
  [7, 0],
  [6, 6],
  [4, 8],
  [4, 8],
  [8, 9],
]
const events: TraceEvent[] = []
function append(event: TraceEvent) {
  events.push({ ...event, seq: String(events.length + 1), operation_id: 'sample-' + events.length })
}
const base = { v: 1 as const, seq: '', operation_id: '' }
append({ ...base, type: 'session.started', payload: { title: '验证调用关系', agent: 'sample' } })
for (const [i, label] of names.entries())
  append({
    ...base,
    type: 'node.added',
    payload: { id: 'symbol' + i, parent_id: 'root', kind: 'symbol', label },
  })
for (const [i, [from, to]] of pairs.entries())
  append({
    ...base,
    type: 'edge.added',
    payload: { from: 'symbol' + from, to: 'symbol' + to, kind: i === 11 ? 'imports' : 'calls' },
  })
append({ ...base, type: 'session.finished', payload: { outcome: 'completed', summary: '已检查' } })
const graph = project(events)
const edges = graph.edges
  .filter((e) => e.kind !== 'contains')
  .map((e, i) => ({
    seq: e.source_seq,
    source: 'n' + (pairs[i][0] + 2),
    target: 'n' + (pairs[i][1] + 2),
  }))

async function openMap(page: Page, incoming?: Promise<void>) {
  const history = incoming ? events.slice(0, names.length + 2) : events
  const initial = project(history)
  await page.route('**/api/v1/**', async (route) => {
    const path = new URL(route.request().url()).pathname
    const ok = (data: unknown) => route.fulfill({ json: { code: 'SUCCESS', data } })
    if (path.endsWith('/login')) return ok({ access_token: 'test' })
    if (path.endsWith('/projects')) return ok([{ id: 1, name: '演示项目' }])
    if (path.endsWith('/trace-sessions')) return ok({ sessions: [] })
    if (path.endsWith('/graph')) return ok(initial)
    if (path.endsWith('/events'))
      return ok({
        events: history,
        last_seq: initial.as_of_seq,
        has_more: false,
        status: initial.status,
      })
    if (path.endsWith('/stream') && incoming) {
      await incoming
      return route.fulfill({
        contentType: 'text/event-stream',
        body: events
          .slice(history.length)
          .map((e) => 'event: trace\nid: ' + e.seq + '\ndata: ' + JSON.stringify(e) + '\n\n')
          .join(''),
      })
    }
    return route.abort()
  })
  await page.goto('./#/projects/1/' + demoId)
  await page.getByLabel('邮箱').fill('sample@example.invalid')
  await page.getByLabel('密码').fill('test-account')
  await page.getByRole('button', { name: '登录', exact: true }).click()
  await expect(page.locator('.trace-card')).toHaveCount(names.length + 1)
  await page.getByRole('button', { name: '调用视图' }).click()
  await expect(page.locator('.react-flow__edge-path')).toHaveCount(incoming ? 1 : pairs.length)
}

// Compare the actual SVG, including the final arrow tangent, with the cards'
// screen rectangles after React Flow has applied its pan/zoom transform.
async function inspect(page: Page) {
  return page.evaluate((expected) => {
    const cards = new Map(
      Array.from(
        document.querySelectorAll<HTMLElement>('.react-flow__node'),
        (n) => [n.dataset.id, n.getBoundingClientRect()] as const,
      ),
    )
    const boxes = [...cards.values()]
    const issues: string[] = []
    const toolbar = document.querySelector('.map-bar')!
    if (toolbar.scrollWidth > toolbar.clientWidth) issues.push('toolbar overflow')
    if (
      toolbar.getBoundingClientRect().bottom >
      document.querySelector('.react-flow')!.getBoundingClientRect().top + 0.1
    )
      issues.push('toolbar overlaps canvas')
    for (const [i, a] of boxes.entries()) {
      if (
        boxes
          .slice(i + 1)
          .some((b) => a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top)
      )
        issues.push('overlap')
    }
    function dist(p: DOMPoint, b: DOMRect) {
      return Math.hypot(
        Math.max(0, p.x - b.right, b.left - p.x),
        Math.max(0, p.y - b.bottom, b.top - p.y),
      )
    }
    const seen = new Set()
    for (const { seq, source, target } of expected) {
      const path = document.querySelector<SVGPathElement>(
        '[data-id="e' + seq + '"] .react-flow__edge-path',
      )!
      const d = path.getAttribute('d')
      if (!d || seen.has(d) || !path.getAttribute('marker-end'))
        issues.push('missing or merged arrow ' + seq)
      seen.add(d)
      const matrix = path.getScreenCTM()!
      const point = (n: number) => path.getPointAtLength(n).matrixTransform(matrix)
      const length = path.getTotalLength()
      const a = cards.get(source)!,
        b = cards.get(target)!
      if (dist(point(0), a) > 0.1) issues.push('wrong tail ' + seq)
      const tip = dist(point(length), b)
      if (Math.abs(tip - 3 * matrix.a) > 0.2 || tip >= dist(point(length - 1), b))
        issues.push('wrong tip ' + seq)
      for (let t = 2; t < length; t += 3) {
        const p = point(t)
        if (
          boxes.some(
            (b) =>
              p.x > b.left + 0.1 && p.x < b.right - 0.1 && p.y > b.top + 0.1 && p.y < b.bottom - 0.1,
          )
        ) {
          issues.push('crossed card ' + seq)
          break
        }
      }
    }
    return issues
  }, edges)
}

test('a growing call graph keeps the selected caller and attached paths in place', async ({ page }) => {
  await page.setViewportSize({ width: 1007, height: 848 })
  let arrive!: () => void
  const pending = new Promise<void>((resolve) => {
    arrive = resolve
  })
  await openMap(page, pending)
  const caller = page.locator('.trace-card').filter({ hasText: '请求入口' })
  const selected = page.locator('.trace-card').filter({ hasText: '解析请求' })
  await selected.click()
  await page.getByTitle('缩小', { exact: true }).click()
  const viewport = page.locator('.react-flow__viewport')
  const transform = () => viewport.evaluate((el) => (el as HTMLElement).style.transform)
  const original = await transform()
  const position = await selected.boundingBox()
  arrive()
  await expect(page.locator('.react-flow__edge-path')).toHaveCount(edges.length)
  await expect(page.locator('.timeline code')).toHaveText('25 / 25')
  await expect(selected).toBeInViewport({ ratio: 0.99 })
  expect(await transform()).toEqual(original)
  expect(await selected.boundingBox()).toEqual(position)
  await expect(caller).toBeVisible()
  await expect.poll(() => inspect(page)).toEqual([])
  await page.getByTitle('适应画布').click()
  await expect.poll(() => inspect(page)).toEqual([])
})

for (const worker of [true, false]) {
  test(
    'call routes avoid cards, including cycles, self and parallel links, worker=' + worker,
    async ({ page }, info) => {
      const workers: string[] = []
      page.on('worker', (w) => workers.push(new URL(w.url()).pathname))
      if (!worker)
        await page.addInitScript(() => Object.defineProperty(window, 'Worker', { value: undefined }))
      await page.setViewportSize({ width: 1007, height: 848 })
      await openMap(page)
      if (worker) {
        // Same basename grammar as cmd/server/workbench.go, including built workers.
        expect(workers.some((p) => /^\/app\/assets\/callWorker-[\w-]+\.js$/.test(p))).toBe(true)
      } else expect(workers).toEqual([])
      await expect.poll(() => inspect(page)).toEqual([])
      await page.screenshot({ path: info.outputPath('route-map.png') })
      await page.getByRole('button', { name: '导入 #' + edges[11].seq, exact: true }).press('Enter')
      await expect(page.locator('.inspector h2')).toHaveText('下发任务 → 写入日志')
      await expect(page.locator('.inspector')).toContainText('导入关系 · 事件 #' + edges[11].seq)
      await page.locator('.trace-card').filter({ hasText: '解析请求' }).click()
      await page.getByTitle('只看上下游').click()
      await expect(page.locator('.trace-card')).toHaveCount(4)
      await expect(page.locator('.react-flow__edge-path')).toHaveCount(3)
      await expect(page.locator('.trace-card').filter({ hasText: '其他入口' })).toHaveCount(0)
      await page.screenshot({ path: info.outputPath('route-local.png') })
      await page.getByTitle('显示全部关系').click()
      await expect(page.locator('.react-flow__edge-path')).toHaveCount(edges.length)
      await page.setViewportSize({ width: 390, height: 844 })
      await expect(page.locator('.vertical .trace-card')).toHaveCount(names.length)
      await expect(page.locator('.react-flow__edge-path')).toHaveCount(edges.length)
      await expect.poll(() => inspect(page)).toEqual([])
    },
  )
}
