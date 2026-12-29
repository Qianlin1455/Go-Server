import { expect, test } from '@playwright/test'
import { demoEvents, demoId } from '../src/protocol.js'
import { project } from '../src/projection.js'

for (const viewport of [
  { width: 1440, height: 920 },
  { width: 390, height: 844 },
]) {
  test('a newly started session leaves space for arrivals at ' + viewport.width, async ({ page }) => {
    await page.setViewportSize(viewport)
    let send!: () => void
    const later = new Promise<void>((resolve) => {
      send = resolve
    })
    await page.route('**/api/v1/**', async (route) => {
      const url = new URL(route.request().url())
      const ok = (data: unknown) => route.fulfill({ json: { code: 'SUCCESS', data } })
      if (url.pathname.endsWith('/login')) return ok({ access_token: 'memory' })
      if (url.pathname.endsWith('/projects')) return ok([{ id: 1, name: 'Example' }])
      if (url.pathname.endsWith('/trace-sessions')) return ok({ sessions: [] })
      if (url.pathname.endsWith('/graph')) return ok(project(demoEvents.slice(0, 1)))
      if (url.pathname.endsWith('/stream')) {
        await later
        return route.fulfill({
          contentType: 'text/event-stream',
          body: demoEvents
            .slice(1)
            .map((e) => 'event: trace\nid: ' + e.seq + '\ndata: ' + JSON.stringify(e) + '\n\n')
            .join(''),
        })
      }
      if (url.pathname.endsWith('/events'))
        return ok({ events: demoEvents.slice(0, 1), last_seq: '1', has_more: false })
      return route.abort()
    })
    await page.goto('./#/projects/1/' + demoId)
    await page.getByLabel('邮箱').fill('a@example.invalid')
    await page.getByLabel('密码').fill('benchmark')
    await page.getByRole('button', { name: '登录', exact: true }).click()
    await expect(page.locator('.trace-card')).toHaveCount(1)
    const transform = () =>
      page.locator('.react-flow__viewport').evaluate((el) => (el as HTMLElement).style.transform)
    const initial = await transform()
    send()
    await expect(page.locator('.trace-card')).toHaveCount(6)
    await expect(page.locator('.incoming .trace-card')).toHaveCount(5)
    expect(await transform()).toEqual(initial)
    for (const card of await page.locator('.trace-card').all())
      await expect(card).toBeInViewport({ ratio: 0.99 })
  })
}

test('retains the user viewport across updates, zoom and canvas resize', async ({ page }) => {
  await page.goto('./#/demo')
  await expect(page.locator('.trace-card')).toHaveCount(6)
  await expect
    .poll(() =>
      page.locator('.trace-card.root').evaluate((el) => {
        const canvas = el.closest('.react-flow')!.getBoundingClientRect()
        return el.getBoundingClientRect().left - canvas.left
      }),
    )
    .toBeGreaterThan(16)
  const surface = page.locator('.react-flow__viewport')
  const transform = () => surface.evaluate((element) => (element as HTMLElement).style.transform)
  const before = await transform()
  await page.getByTitle('放大', { exact: true }).click()
  await expect.poll(transform).not.toEqual(before)
  const zoomed = await transform()
  await page.getByLabel('回放到第 6 条').click()
  await expect(page.locator('.trace-card')).toHaveCount(6)
  expect(await transform()).toEqual(zoomed)
  await page.getByLabel('回放到第 9 条').click()
  await page.setViewportSize({ width: 1260, height: 840 })
  await expect(page.locator('.trace-card')).toHaveCount(6)
  expect(await transform()).toEqual(zoomed)
  await page.getByTitle('适应画布').click()
  await expect.poll(transform).not.toEqual(zoomed)
})

test('scrubbing both ways keeps the same cards in place without showing future nodes', async ({
  page,
}) => {
  await page.goto('./#/demo')
  const cards = page.locator('.react-flow__node')
  const positions = () =>
    cards.evaluateAll((nodes) =>
      Object.fromEntries(
        nodes.map((node) => [node.getAttribute('data-id'), (node as HTMLElement).style.transform]),
      ),
    )
  await expect(cards).toHaveCount(6)
  const original = await positions()
  for (const step of [3, 1, 4, 2, 5, 6]) {
    await page.getByLabel('回放到第 ' + step + ' 条').click()
    await expect(cards).toHaveCount(step)
    const current = await positions()
    for (let i = 1; i <= step; i++) {
      expect(current['n' + i]).toBe(original['n' + i])
    }
    await expect(page.locator('.react-flow__edge')).toHaveCount(step - 1)
  }
  await page.getByText(/回到最新/).click()
  await expect(page.locator('.timeline code')).toHaveText('10 / 10')
  expect(await positions()).toEqual(original)
})

test('moving between call endpoints preserves the relation tab and updates its direction', async ({
  page,
}) => {
  await page.goto('./#/demo')
  await page.locator('.trace-card.api').click()
  const panel = page.getByRole('region', { name: '事实详情' })
  await panel.getByRole('button', { name: /调用关系/ }).click()
  await expect(panel.locator('.relation')).toContainText('下游')
  await panel.getByRole('button', { name: 'AskService.Ask' }).click()
  await expect(panel.locator('h2')).toHaveText('AskService.Ask')
  await expect(panel.locator('.relation')).toContainText('上游')
  await expect(page.locator('.trace-card.symbol')).toHaveAttribute('aria-pressed', 'true')
})

test('running root and feature cards show matching blue Rose frames at event three', async ({
  page,
}, info) => {
  await page.setViewportSize({ width: 1007, height: 848 })
  await page.goto('./#/demo')
  await expect(page.locator('.trace-card')).toHaveCount(6)
  await page.getByLabel('回放到第 3 条').click()
  const running = page.locator('.trace-card .status.running')
  await expect(running).toHaveText(['执行中', '执行中'])
  const roses = running.locator('canvas.rose[data-state=working]')
  await expect(roses).toHaveCount(2)
  await expect(page.locator('.trace-card.root .status.running .rose')).toBeInViewport()
  await expect(page.locator('.trace-card.feature .status.running .rose')).toBeInViewport()
  const frames = () =>
    roses.evaluateAll((items) => items.map((el) => (el as HTMLCanvasElement).toDataURL()))
  const first = (await frames())[0]
  await expect
    .poll(async () => {
      const [root, feature] = await frames()
      return root !== first && root === feature
    })
    .toBe(true)
  await page.screenshot({ path: info.outputPath('rose-cards.png') })
  await page.getByLabel('回放到第 2 条').click()
  await expect(page.locator('.inspector .status.running .rose')).toBeVisible()
  await page.getByLabel('回放到第 9 条').click()
  await expect(roses).toHaveCount(1)
  await page.getByText(/回到最新/).click()
  await expect(roses).toHaveCount(0)
})

test('Rose moves only while needed and respects reduced motion during replay', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await page.goto('./#/demo')
  const icon = page.locator('.connection .rose')
  await expect(icon).toHaveAttribute('data-state', 'done')
  const activeColor = await page
    .locator('.modes [aria-pressed="true"]')
    .evaluate((el) => getComputedStyle(el).backgroundColor)
  await expect(icon).toHaveCSS('color', activeColor)
  await expect(page.locator('.trace-card[aria-pressed="true"]')).toHaveCSS(
    'border-top-color',
    activeColor,
  )
  await page.getByLabel('回放到第 3 条').click()
  await expect(icon).toHaveAttribute('data-state', 'waiting')
  const changes = () =>
    icon.evaluate(async (el: HTMLCanvasElement) => {
      const from = el.toDataURL()
      for (let i = 0; i < 6; i++) await new Promise(requestAnimationFrame)
      return from !== el.toDataURL()
    })
  expect(await changes()).toBe(false)
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  await expect.poll(changes).toBe(true)
  await page.getByRole('button', { name: '继续回放' }).click()
  await expect(icon).toHaveAttribute('data-state', 'working')
  await page.getByRole('button', { name: '暂停回放' }).click()
  await expect(icon).toHaveAttribute('data-state', 'waiting')
  await page.getByText(/回到最新/).click()
  await expect(icon).toHaveAttribute('data-state', 'done')
  await expect.poll(changes).toBe(false)
})

test('call layout works when workers are unavailable', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(window, 'Worker', { value: undefined })
  })
  await page.goto('./#/demo')
  await page.getByRole('button', { name: '调用视图' }).click()
  await expect(page.locator('.trace-card')).toHaveCount(2)
  await expect(page.locator('.react-flow__edge')).toHaveCount(1)
  await page.getByLabel('回放到第 6 条').click()
  await expect(page.locator('.trace-card')).toHaveCount(0)
  await page.getByLabel('回放到第 7 条').click()
  await expect(page.locator('.react-flow__edge')).toHaveCount(1)
})

test('the index centers once and only a double click requests source', async ({ page }) => {
  let requests = 0
  const version = { revision_sha: 'a'.repeat(40), import_job_id: '75' }
  await page.route('**/api/v1/**', async (route) => {
    const path = new URL(route.request().url()).pathname
    const ok = (data: unknown) => route.fulfill({ json: { code: 'SUCCESS', data } })
    if (path.endsWith('/login')) return ok({ access_token: 'memory' })
    if (path.endsWith('/projects')) return ok([{ id: 1, name: 'Example' }])
    if (path.endsWith('/trace-sessions')) return ok({ sessions: [] })
    if (path.endsWith('/graph')) return ok({ ...project(demoEvents), ...version })
    if (path.endsWith('/events')) return ok({ events: demoEvents, last_seq: '10', has_more: false })
    if (path.endsWith('/nodes/service-file/source')) {
      requests++
      return ok({ ...version, status: 'file_missing', node_id: 'service-file', candidates: [] })
    }
    return route.abort()
  })
  await page.goto('./#/projects/1/' + demoId)
  await page.getByLabel('邮箱').fill('a@example.invalid')
  await page.getByLabel('密码').fill('benchmark')
  await page.getByRole('button', { name: '登录', exact: true }).click()
  const card = page.locator('.trace-card.file').filter({ hasText: 'ask_service.go' })
  await card.waitFor()
  await page.locator('.node-list').getByTitle('ask_service.go').click()
  await expect
    .poll(() =>
      card.evaluate((el) => {
        const canvas = el.closest('.react-flow')!.getBoundingClientRect()
        const target = el.getBoundingClientRect()
        return Math.abs(target.left + target.width / 2 - (canvas.left + canvas.width / 2))
      }),
    )
    .toBeLessThan(2)
  const transform = () =>
    page.locator('.react-flow__viewport').evaluate((el) => (el as HTMLElement).style.transform)
  const before = await transform()
  await card.click()
  expect(requests).toBe(0)
  expect(await transform()).toBe(before)
  await card.dblclick()
  await expect(page.getByRole('dialog')).toContainText('此文件不在绑定的快照里')
  expect(requests).toBe(1)
  expect(await transform()).toBe(before)
})
