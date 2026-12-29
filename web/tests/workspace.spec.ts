import { test, expect, type Page } from '@playwright/test'
import { project } from '../src/projection.js'
import type { TraceEvent } from '../src/protocol.js'

const first = { id: 1, name: '订单服务' }
const other = { id: 2, name: '订单数据服务与外部接口依赖关系追踪' }
const task = { id: 33, project_id: 1, status: 'todo', version: 1, title: '排查库存不足' }
const job = {
  id: 24,
  project_id: 1,
  repository_id: 7,
  owner: 'acme',
  repo: 'service',
  status: 'succeeded',
  revision_sha: 'b'.repeat(40),
  attempts: 1,
}
const repo = {
  id: 7,
  project_id: 1,
  owner: 'acme',
  repo: 'service',
  default_branch: 'main',
  last_sha: job.revision_sha,
}

async function setup(page: Page) {
  const projects = [first, other]
  let tasks = [task, { ...task, id: 34, title: '取消订单' }]
  let jobs = [job]
  let repos = [repo]
  let conflict = false
  const writes: { body: string; url: string; key?: string }[] = []
  let events: TraceEvent[] = []
  let rejectStart = false
  let rejectImport = false
  let pending = false
  let active = ''
  const errors: string[] = []
  page.on('pageerror', (e) => errors.push(e.name))
  await page.route('**/api/v1/**', async (route) => {
    const request = route.request()
    const url = new URL(request.url())
    const path = url.pathname.replace('/api/v1', '')
    const ok = (data: unknown, status = 200) =>
      route.fulfill({ status, json: { code: 'SUCCESS', data } })
    const list = (items: unknown[]) => ok({ items, total: items.length, page: 1, page_size: 20 })
    if (path === '/auth/login') return ok({ access_token: 'not-a-real-credential' })
    expect(request.headers().authorization).toBe('Bearer not-a-real-credential')
    if (path === '/projects') {
      if (request.method() === 'GET') return ok(projects)
      const entry = { ...request.postDataJSON(), id: 3 }
      projects.unshift(entry)
      return ok(entry, 201)
    }
    if (path.startsWith('/tasks/33/status')) {
      expect(request.method()).toBe('PATCH')
      expect(request.postDataJSON()).toEqual({ status: 'doing', version: 1 })
      tasks = [{ ...task, version: 2, status: 'doing' }]
      if (conflict) return route.fulfill({ status: 409, json: { code: 'VERSION_CONFLICT' } })
      return route.fulfill({ status: 204 })
    }
    const pid = path.split('/')[2]
    if (path.endsWith('/tasks')) {
      if (request.method() === 'POST') {
        const entry = { ...task, ...request.postDataJSON(), id: 35, project_id: Number(pid) }
        tasks.unshift(entry)
        return ok(entry, 201)
      }
      return list(tasks.filter((t) => String(t.project_id) === pid))
    }
    if (path.endsWith('/repositories')) {
      if (request.method() === 'POST') {
        const body = request.postDataJSON()
        expect(body).toEqual({ owner: 'octocat', repo: 'Spoon-Knife' })
        const entry = { ...repo, ...body, id: 21, project_id: Number(pid) }
        repos.unshift(entry)
        return ok(entry, 201)
      }
      return list(repos.filter((r) => String(r.project_id) === pid))
    }
    if (path.endsWith('/imports')) {
      if (request.method() === 'POST') {
        writes.push({ body: request.postData()!, url: path, key: request.headers()['idempotency-key'] })
        if (rejectImport) {
          rejectImport = false
          return route.abort('failed')
        }
        pending = true
        return ok({ job_id: 42, status: 'queued' }, 202)
      }
      const rows = jobs.filter((j) => String(j.project_id) === pid)
      if (pending) {
        pending = false
        const entry = {
          ...job,
          owner: 'octocat',
          repo: 'Spoon-Knife',
          id: 42,
          repository_id: 21,
          project_id: Number(pid),
        }
        jobs = [entry, ...jobs]
        return list([{ ...entry, status: 'running' }, ...rows])
      }
      return list(rows)
    }
    if (path.endsWith('/trace-sessions')) return ok({ sessions: [] })
    if (request.method() === 'PUT') {
      writes.push({ body: request.postData()!, url: path })
      const body = request.postDataJSON()
      active = path
      events = [{ ...body, seq: '1' }]
      if (rejectStart) {
        rejectStart = false
        return route.abort('failed')
      }
      return ok({ seq: '1', last_seq: '1', status: 'running', duplicate: writes.length > 1 })
    }
    if (path === active + '/graph') return ok({ ...project(events), revision_sha: job.revision_sha })
    if (path === active + '/events') {
      if (request.method() === 'POST') {
        events = [events[0], { ...request.postDataJSON(), seq: '2' }]
        return ok({ seq: '2', last_seq: '2', status: 'cancelled' })
      }
      return ok({
        events: events.slice(Number(url.searchParams.get('after_seq'))),
        last_seq: String(events.length),
        status: project(events).status,
        has_more: false,
      })
    }
    if (path.endsWith('/stream')) return route.fulfill({ status: 404 })
    errors.push(path)
    return route.abort()
  })
  return {
    errors,
    writes,
    failStart() {
      rejectStart = true
    },
    failImport() {
      rejectImport = true
    },
    conflict() {
      conflict = true
    },
  }
}
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })
async function login(page: Page) {
  await page.getByLabel('邮箱').fill('hello@example.test')
  await page.getByLabel('密码').fill('not-a-real-password')
  await button(page, '登录').click()
}
async function fit(page: Page) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
  for (const el of await page
    .locator('.workspace-main:visible,.workspace-nav:visible,header:visible,dialog:visible')
    .all()) {
    expect(await el.evaluate((e) => e.scrollWidth - e.clientWidth)).toBeLessThanOrEqual(1)
  }
}

test('custom title, task and fixed import survive a lost start reply and continue the same graph', async ({
  page,
}) => {
  const model = await setup(page)
  model.failStart()
  await page.goto('./')
  await expect(page.locator('.trace-card')).toHaveCount(0)
  await button(page, '新建执行').click()
  await login(page)
  const dialog = page.getByRole('dialog')
  await expect(dialog.getByLabel('根节点标题')).toHaveValue('')
  await expect(button(page, '开始执行')).toBeDisabled()
  await dialog.getByLabel(/关联任务/).selectOption('33')
  await expect(dialog.getByLabel('根节点标题')).toHaveValue(task.title)
  await dialog.getByLabel('根节点标题').fill('核对取消订单时的库存')
  await dialog.getByLabel(/关联任务/).selectOption('34')
  await dialog.getByLabel(/源码版本/).selectOption('24')
  await dialog.getByLabel('Agent 名称').fill('Claude Code')
  await button(page, '开始执行').click()
  await expect(dialog.getByRole('alert')).toContainText('沿用原执行编号')
  await expect(dialog.getByLabel('根节点标题')).toBeDisabled()
  await button(page, '重试创建').click()
  await expect(page.locator('.trace-card.root')).toContainText('核对取消订单时的库存')
  expect(model.writes).toHaveLength(2)
  expect(model.writes[0]).toEqual(model.writes[1])
  expect(JSON.parse(model.writes[0].body)).toEqual({
    v: 1,
    operation_id: expect.any(String),
    type: 'session.started',
    payload: { title: '核对取消订单时的库存', agent: 'Claude Code', task_id: 34, import_job_id: 24 },
  })
  await page.locator('.first-agent').click()
  await expect(dialog).toContainText('parent_id=root')
  await expect(dialog).toContainText(model.writes[0].url.split('/').at(-1)!)
  await expect(dialog).not.toContainText('not-a-real-credential')
  await dialog.getByText('取消本次执行').click()
  await dialog.getByLabel('取消原因').fill('取消联调')
  await button(page, '确认取消执行').click()
  await expect(page.locator('.trace-card.root')).toContainText('已取消')
  await page.getByLabel('回放到第 1 条').click()
  await page.getByTitle('使用帮助').click()
  await expect(dialog).toContainText('这次执行已结束')
  await expect(dialog).not.toContainText('parent_id=root')
  expect(model.errors).toEqual([])
})

test('existing accounts can create more projects and tasks, then start with no snapshot', async ({
  page,
}) => {
  const model = await setup(page)
  await page.goto('./#/projects/1')
  await login(page)
  await button(page, '新建项目').click()
  const dialog = page.getByRole('dialog')
  await dialog.getByLabel('项目名称').fill('订单核对')
  await dialog.getByLabel(/项目描述/).fill('  对账流程  ')
  await button(page, '创建项目').click()
  await expect(page.getByRole('heading', { name: '订单核对' })).toBeVisible()
  await button(page, '创建任务').click()
  await dialog.getByLabel('任务标题').fill('核对发货单')
  await dialog.getByRole('button', { name: '创建任务' }).click()
  await button(page, '以此任务新建执行').click()
  await expect(dialog.getByLabel('根节点标题')).toHaveValue('核对发货单')
  await dialog.getByLabel(/关联任务/).selectOption('')
  await dialog.getByLabel('根节点标题').fill('空白执行')
  await button(page, '开始执行').click()
  await expect(page.locator('.trace-card.root')).toContainText('空白执行')
  expect(JSON.parse(model.writes[0].body).payload).toEqual({ title: '空白执行', agent: 'Codex' })
  expect(model.writes[0].url).toContain('/projects/3/')
  await button(page, '新建执行').click()
  await expect(dialog.getByLabel('根节点标题')).toHaveValue('')
  await button(page, '取消').click()
  await page.getByRole('link', { name: '工作区', exact: true }).click()
  await expect(page.getByRole('heading', { name: '订单核对' })).toBeVisible()
  expect(model.errors).toEqual([])
})

test('only the successful fixed version can be started and import retries reuse a key', async ({
  page,
}) => {
  const model = await setup(page)
  model.failImport()
  await page.goto('./')
  await button(page, '导入仓库').click()
  await login(page)
  const dialog = page.getByRole('dialog')
  await dialog.getByLabel('GitHub 仓库地址').fill('https://github.com/octocat/Spoon-Knife.git')
  await button(page, '绑定并导入').click()
  await button(page, '重试提交').click()
  const row = page.locator('.repo-job').filter({ hasText: 'Spoon-Knife' })
  await expect(row).toContainText('导入中')
  await expect(row.getByRole('button', { name: '用此版本执行' })).toHaveCount(0)
  expect(model.writes).toHaveLength(2)
  expect(model.writes[0].key).toBeTruthy()
  expect(model.writes[0]).toEqual(model.writes[1])
  expect(model.writes[0].body).toBe('{"repository_id":21}')
  await row.getByRole('button', { name: '用此版本执行' }).click()
  await expect(dialog.getByLabel(/源码版本/)).toHaveValue('42')
  await dialog.getByLabel('根节点标题').fill('检查指定的提交')
  await button(page, '开始执行').click()
  await expect(page.locator('.trace-card.root')).toContainText('检查指定的提交')
  expect(JSON.parse(model.writes[2].body).payload.import_job_id).toBe(42)
  expect(model.errors).toEqual([])
})
test('a task status conflict refreshes the version without an automatic second write', async ({
  page,
}) => {
  const model = await setup(page)
  model.conflict()
  await page.goto('./#/projects/1/tasks')
  await login(page)
  await page
    .locator('.task-item')
    .filter({ hasText: task.title })
    .getByRole('button', { name: '标为进行中' })
    .click()
  await expect(page.getByRole('alert')).toContainText('任务已在别处修改')
  await expect(button(page, '移回待处理')).toBeVisible()
  await page.getByRole('link', { name: '关联执行' }).click()
  await expect(page).toHaveURL(/sessions\?task_id=33$/)
  expect(model.errors).toEqual([])
})
for (const width of [360, 390, 810, 1007, 1440])
  test('workspace actions stay reachable at ' + width, async ({ page }) => {
    const model = await setup(page)
    await page.setViewportSize({ width, height: width <= 390 ? 760 : 848 })
    await page.goto('./')
    await expect(button(page, '创建任务')).toBeVisible()
    await fit(page)
    await login(page)
    await expect(page.getByRole('heading', { name: first.name })).toBeVisible()
    await expect(button(page, '新建项目')).toBeVisible()
    await fit(page)
    await button(page, '新建执行').click()
    await page.getByLabel('根节点标题').fill('长'.repeat(201))
    await expect(button(page, '开始执行')).toBeDisabled()
    await fit(page)
    await button(page, '取消').click()
    await button(page, '导入仓库').click()
    await expect(page.getByLabel('GitHub 仓库地址')).toBeVisible()
    await fit(page)
    await button(page, '取消').click()
    await expect(page.locator('.repo-job')).toBeVisible()
    await fit(page)
    if (width <= 880) await button(page, '切换项目').click()
    await page.getByTitle(other.name).click()
    await expect(page.getByRole('heading', { name: other.name })).toBeVisible()
    await expect(page.getByText(task.title, { exact: true })).toHaveCount(0)
    await fit(page)
    await button(page, '新建执行').click()
    await page.getByLabel('根节点标题').fill('适配小屏')
    await button(page, '开始执行').click()
    await expect(page.locator('.trace-card.root')).toContainText('适配小屏')
    await fit(page)
    expect(model.errors).toEqual([])
  })
