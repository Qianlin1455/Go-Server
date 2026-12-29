import { test, expect, type Page, type Route } from '@playwright/test'
import { project } from '../src/projection.js'
import { demoEvents, demoId } from '../src/protocol.js'
import type { Review } from '../src/evidence.js'

const sha = 'a'.repeat(40)
const version = { revision_sha: sha, import_job_id: '23' }
const location = {
  ...version,
  node_id: 'handler-file',
  file_id: '91',
  path: 'internal/handler/ask_handler.go',
  status: 'available',
  line_start: 86,
  line_end: 86,
  content_sha256: 'c'.repeat(64),
  candidates: [{ node_id: 'handler-file' }],
}
const file = {
  ...location,
  file_id: 91,
  import_job_id: 23,
  content: '// old snapshot\n'.repeat(85) + 'callSite()\n',
}
const citation = {
  evidence_id: 'e1',
  path: file.path,
  revision_sha: sha,
  line_start: 81,
  line_end: 86,
  content_sha256: 'd'.repeat(64),
}
const ok = (route: Route, data: unknown) => route.fulfill({ json: { code: 'SUCCESS', data } })
async function open(page: Page, extra: (route: Route, path: string) => Promise<void>) {
  await page.route('**/api/v1/**', async (route) => {
    const path = new URL(route.request().url()).pathname
    if (path.endsWith('/login')) return ok(route, { access_token: 'fake' })
    if (path.endsWith('/projects')) return ok(route, [{ id: 1, name: 'Go-Server' }])
    if (path.endsWith('/trace-sessions')) return ok(route, { sessions: [] })
    if (path.endsWith('/graph')) return ok(route, { ...project(demoEvents), task_id: '4', ...version })
    if (path.endsWith('/events'))
      return ok(route, { events: demoEvents, last_seq: '10', has_more: false })
    return extra(route, path)
  })
  await page.goto('./#/projects/1/' + demoId)
  await page.getByLabel('邮箱').fill('a@example.test')
  await page.getByLabel('密码').fill('test-not-real')
  await page.getByRole('button', { name: '登录' }).click()
}

test('edge opens the fixed file, prompts are opt-in, citations jump to span and reject wrong versions', async ({
  page,
}, info) => {
  let asks = 0
  await open(page, async (route, path) => {
    if (path.endsWith('/nodes/handler-file/source')) return ok(route, location)
    if (path.endsWith('/source-files/91')) return ok(route, file)
    if (path.endsWith('/nodes/handler-file/ask/stream'))
      return route.fulfill({ status: 404, body: '404 page not found' })
    if (path.endsWith('/nodes/handler-file/ask')) {
      asks++
      expect(route.request().postDataJSON()).toEqual({ question: '什么情况下跳过？' })
      if (asks === 1) return ok(route, { ...version, answer: '测试用回答', citations: [citation] })
      if (asks === 2)
        return ok(route, {
          ...version,
          answer: '不可见',
          citations: [{ ...citation, revision_sha: 'b'.repeat(40) }],
        })
      if (asks === 3) return route.fulfill({ json: { code: 'INSUFFICIENT_EVIDENCE', data: {} } })
      return route.fulfill({ status: 503, json: { code: 'AI_DISABLED' } })
    }
    return route.abort()
  })
  await page.getByRole('button', { name: '调用视图' }).click()
  await page.locator('.react-flow__edge').click()
  await page.getByText('查看源码与提问').click()
  await expect(page.locator('mark')).toHaveText('86callSite()')
  expect(asks).toBe(0)
  await page.getByLabel('节点问题').fill('什么情况下跳过？')
  const ask = page.getByRole('button', { name: '提问', exact: true })
  await ask.click()
  await page.locator('.answer .candidate').click()
  await expect(page.locator('mark')).toHaveCount(6)
  await page.screenshot({ path: info.outputPath('source.png') })
  await expect(page.getByLabel('节点问题')).toHaveValue('')
  await page.getByRole('button', { name: '重用问题' }).click()
  await expect(page.getByLabel('节点问题')).toHaveValue('什么情况下跳过？')
  await expect(page.getByLabel('节点问题')).toBeFocused()
  await ask.click()
  await expect(page.getByText(/引用与所选快照不一致/)).toBeVisible()
  await expect(page.getByText('不可见')).toHaveCount(0)
  await ask.click()
  await expect(page.getByText(/缺少足够的源码证据/)).toBeVisible()
  await ask.click()
  await expect(page.getByText(/尚未配置模型/)).toBeVisible()
  await expect(ask).toBeDisabled()
})
test('multiple files require selection and the wrong version never renders', async ({ page }) => {
  await open(page, async (route, path) => {
    if (path.endsWith('/nodes/evidence/source'))
      return ok(route, {
        ...version,
        node_id: 'evidence',
        status: 'choose_file',
        candidates: [
          { node_id: 'handler-file', path: file.path },
          { node_id: 'service-file', path: 'internal/service/ask_service.go' },
        ],
      })
    if (path.endsWith('/nodes/handler-file/source')) return ok(route, location)
    if (path.endsWith('/source-files/91')) return ok(route, { ...file, revision_sha: 'newer' })
    return route.abort()
  })
  await page.getByText('查看源码与提问').click()
  await expect(page.locator('.candidate')).toHaveCount(2)
  await page.locator('.candidate').first().click()
  await expect(page.getByRole('alert')).toContainText('哈希不一致')
  await expect(page.locator('mark')).toHaveCount(0)
})
test('draft, lost reply, CAS conflict, explicit reconfirmation and audit', async ({ page }, info) => {
  const review: Review = {
    task: { id: '4', project_id: '1', title: '核实返回路径', status: 'doing', version: 2 },
    evidence: [],
    audits: [],
  }
  let writes = 0
  let patches = 0
  await open(page, async (route, path) => {
    if (path.endsWith('/tasks/4/retrospective')) return ok(route, review)
    if (path.endsWith('/tasks/4/evidence')) {
      writes++
      const body = route.request().postDataJSON()
      expect(body.type).toEqual('experiment_text')
      expect(body.text).toContain('事件 #10')
      review.evidence.push({ ...body, id: String(writes) })
      if (writes === 2) return route.abort('connectionreset')
      return ok(route, review.evidence.at(-1))
    }
    if (path.endsWith('/tasks/4/status')) {
      patches++
      expect(route.request().method()).toBe('PATCH')
      expect(route.request().postDataJSON()).toEqual({ status: 'done', version: review.task.version })
      review.task.version++
      if (patches === 1) return route.fulfill({ status: 409, json: { code: 'VERSION_CONFLICT' } })
      review.task.status = 'done'
      review.audits.push({
        id: '11',
        from_status: 'doing',
        to_status: 'done',
        from_version: 3,
        to_version: 4,
      })
      return route.fulfill({ status: 204 })
    }
    return route.abort()
  })
  await page.getByText('任务证据与复盘 #4').click()
  const modal = page.getByRole('dialog')
  const finish = modal.getByRole('button', { name: '完成任务', exact: true })
  await expect(finish).toBeDisabled()
  await expect(modal.getByRole('radio').first()).toBeDisabled()
  await modal.getByRole('radio').nth(1).check()
  await modal.getByText('保存草稿', { exact: true }).click()
  expect(writes).toBe(0)
  await modal.getByText('确认保存草稿').click()
  await expect(modal.getByText('已有草稿')).toBeDisabled()
  await expect(finish).toBeDisabled()
  await modal.getByText('提交证据', { exact: true }).click()
  await modal.getByText('确认提交证据').dblclick()
  await expect(modal.getByText(/复盘已找到相同证据/)).toBeVisible()
  expect(writes).toBe(2)
  expect(patches).toBe(0)
  await page.screenshot({ path: info.outputPath('review.png') })
  await finish.click()
  await modal.getByText('确认完成任务').click()
  await expect(modal.getByText(/版本冲突/)).toBeVisible()
  expect(patches).toBe(1)
  await finish.click()
  await modal.getByText('确认完成任务').click()
  await expect(modal.getByText('进行中 v3 → 已完成 v4')).toBeVisible()
  expect(patches).toBe(2)
})

test('streams previews, discards cancelled or unverified text, then links the final source', async ({
  page,
}, info) => {
  // Control the delivery boundaries, including a pause with no terminal event.
  await page.addInitScript(() => {
    const upstream = window.fetch.bind(window)
    window.fetch = async (input, init) => {
      if (!String(input).endsWith('/nodes/handler-file/ask/stream')) return upstream(input, init)
      if (init?.method !== 'POST' || new Headers(init.headers).get('Accept') !== 'text/event-stream')
        throw new Error('unexpected request')
      const encoder = new TextEncoder()
      let receive: (event: Event) => void
      const body = new ReadableStream({
        start(controller) {
          receive = (event) => controller.enqueue(encoder.encode((event as CustomEvent<string>).detail))
          window.addEventListener('deliver', receive)
        },
        cancel() {
          window.removeEventListener('deliver', receive)
          document.documentElement.dataset.cancelled = 'yes'
        },
      })
      return new Response(body, { headers: { 'Content-Type': 'text/event-stream; charset=utf-8' } })
    }
  })
  const deliver = (type: string, value: unknown) =>
    page.evaluate(
      (detail) => window.dispatchEvent(new CustomEvent('deliver', { detail })),
      'event: ' + type + '\ndata: ' + JSON.stringify(value) + '\n\n',
    )
  await open(page, async (route, path) => {
    if (path.endsWith('/nodes/evidence/source'))
      return ok(route, { ...version, node_id: 'evidence', status: 'no_location', candidates: [] })
    if (path.endsWith('/nodes/handler-file/source')) return ok(route, location)
    if (path.endsWith('/source-files/91')) return ok(route, file)
    return route.abort()
  })
  await page.getByText('查看源码与提问').click()
  await expect(page.getByText(/请选择下级节点中的文件/)).toBeVisible()
  await expect(page.locator('.source-dialog .rose')).toHaveAttribute('data-state', 'waiting')
  await page.locator('.candidate').filter({ hasText: file.path }).click()
  await page.getByText('哪些分支会提前返回？').click()
  const ask = page.getByRole('button', { name: '提问', exact: true })
  const preview = page.locator('.answer.streaming')
  const rose = page.locator('.node-chat .rose')
  await ask.click()
  await expect(rose).toHaveAttribute('data-state', 'thinking')
  await expect(rose).toHaveAttribute('aria-hidden', 'true')
  await expect(page.getByText('等待模型响应…')).toBeVisible()
  const loader = await rose.elementHandle()
  await page.screenshot({ path: info.outputPath('rose-thinking.png') })
  await deliver('delta', { text: '第一段' })
  await expect(preview).toHaveText('第一段')
  await expect(rose).toHaveAttribute('data-state', 'working')
  expect(await loader.evaluate((el) => el.isConnected)).toBe(true)
  await expect(page.getByText('生成中，引用待核对')).toBeVisible()
  await expect(page.locator('.citation')).toHaveCount(0)
  await deliver('delta', { text: '接着回答' })
  await expect(preview).toHaveText('第一段接着回答')
  await page.getByRole('button', { name: '事实', exact: true }).click()
  await expect(preview).toBeHidden()
  await deliver('delta', { text: '。' })
  await page.getByRole('button', { name: 'Agent 问答' }).click()
  await expect(preview).toHaveText('第一段接着回答。')
  await page.getByRole('button', { name: '停止生成' }).click()
  await expect(page.locator('html')).toHaveAttribute('data-cancelled', 'yes')
  await expect(page.getByText(/已停止生成/)).toBeVisible()
  await expect(rose).toHaveCount(0)
  await expect(page.getByText(/第一段/)).toHaveCount(0)
  const done = (ref: typeof citation) =>
    deliver('done', {
      code: 'SUCCESS',
      data: { ...version, answer: '第一段回答完毕', citations: [ref] },
    })
  await ask.click()
  await expect(rose).toHaveAttribute('data-state', 'thinking')
  await deliver('delta', { text: '第一段' })
  await expect(preview).toHaveText('第一段')
  await done({ ...citation, path: 'elsewhere.go' })
  await expect(page.getByText(/引用与所选快照不一致/)).toBeVisible()
  await expect(rose).toHaveAttribute('data-state', 'error')
  await expect(page.getByText(/第一段/)).toHaveCount(0)
  await ask.click()
  await expect(rose).toHaveAttribute('data-state', 'thinking')
  await deliver('delta', { text: '第一段' })
  await expect(preview).toHaveText('第一段')
  await deliver('delta', { text: '回答完毕' })
  await done({ ...citation, line_start: 1 })
  await expect(page.getByText('已核对引用')).toBeVisible()
  await expect(rose).toHaveAttribute('data-state', 'done')
  await expect(page.getByText('第一段回答完毕')).toBeVisible()
  await expect(page.getByLabel('节点问题')).toHaveValue('')
  await page.locator('.citation button').click()
  await expect(page.locator('mark')).toHaveCount(86)
  const reported = page.locator('mark[data-reported]')
  await expect(reported).toHaveText('86callSite()')
  await expect(reported).toBeInViewport()
  await page.locator('.source-code').evaluate((el) => {
    el.scrollTop = 0
  })
  await expect(reported).not.toBeInViewport()
  await page.locator('.citation button').click()
  await expect(reported).toBeInViewport()
  await page.getByRole('button', { name: '返回上报位置' }).click()
  await expect(page.locator('mark')).toHaveCount(1)
})

for (const width of [888, 1280]) {
  test('light canvas, linked panels and visible call endpoints at ' + width, async ({ page }, info) => {
    await page.emulateMedia({ colorScheme: 'dark' })
    await page.setViewportSize({ width, height: width === 888 ? 848 : 720 })
    await open(page, async (route, path) => {
      if (path.endsWith('/nodes/handler-file/source')) return ok(route, location)
      if (path.endsWith('/source-files/91')) return ok(route, file)
      return route.abort()
    })
    const surface = page.locator('.react-flow')
    const all = page.locator('.trace-card')
    await expect(all).toHaveCount(6)
    await expect(surface).toHaveCSS('background-color', 'rgb(255, 255, 255)')
    await expect(page.locator('.insight')).toHaveCount(0)
    await expect
      .poll(() => all.first().evaluate((el) => el.getBoundingClientRect().width))
      .toBeGreaterThan(172)
    await page.screenshot({ path: info.outputPath('map-' + width + '.png') })
    await page.getByRole('button', { name: '调用视图' }).click()
    await page.locator('.react-flow__edge').click()
    await page.getByText('查看源码与提问').click()
    await expect(page.locator('mark')).toHaveText('86callSite()')
    await expect
      .poll(() =>
        all.evaluateAll(
          (cards) =>
            cards.length === 2 &&
            cards.every((el) => {
              const parent = el.closest('.react-flow')!.getBoundingClientRect()
              const rect = el.getBoundingClientRect()
              return (
                rect.left > parent.left &&
                rect.right < parent.right &&
                rect.top > parent.top &&
                rect.bottom < parent.bottom
              )
            }),
        ),
      )
      .toBe(true)
    await page.screenshot({ path: info.outputPath('panel-' + width + '.png') })
    await page.getByRole('button', { name: '事实', exact: true }).click()
    const pane = page.getByRole('dialog', { name: '节点解读' })
    await expect(pane.getByText('关联事件')).toBeVisible()
    await pane.getByText('记录调用').click()
    await expect(pane.locator('pre:visible')).toContainText('demo-07')
    await pane.getByRole('button', { name: '图中定位' }).click()
    await page.keyboard.press('Escape')
    await expect(pane).toHaveCount(0)
    await page.getByTitle('收起详情').click()
    await expect(page.getByTitle('展开详情')).toBeVisible()
    await page.getByRole('button', { name: '层级视图' }).click()
    await page.getByRole('button', { name: '从头回放' }).click()
    await expect(page.locator('.timeline code')).toHaveText('1 / 10')
    await page.locator('.trace-card.root').click()
    await expect(page.getByRole('button', { name: '继续回放' })).toBeVisible()
    await expect(page.getByTitle('收起详情')).toBeVisible()
  })
}
