import { test, expect } from '@playwright/test'
import { project } from '../src/projection.js'
import { demoEvents as events, demoId } from '../src/protocol.js'

test('projects and execution route survive refresh, accounts cannot see each other', async ({
  page,
}) => {
  const other = demoId.replace(/^./, '7')
  const third = demoId.replace(/^./, '8')
  let account = ''
  let denied = false
  await page.route('**/api/v1/**', async (route) => {
    const req = route.request()
    const url = new URL(req.url())
    const ok = (data: unknown) => route.fulfill({ json: { code: 'SUCCESS', data } })
    if (url.pathname.endsWith('/login')) {
      account = req.postDataJSON().email
      return ok({ access_token: 'private-' + account })
    }
    expect(req.headers().authorization).toBe('Bearer private-' + account)
    expect(req.url()).not.toContain('private-')
    if (url.pathname.endsWith('/projects'))
      return ok([
        { id: 1, name: '示例项目' },
        { id: 2, name: '项目 B' },
      ])
    if (/\/(tasks|repositories|imports)$/.test(url.pathname)) return ok({ items: [], total: 0 })
    if (url.pathname.endsWith('/trace-sessions'))
      return ok({
        sessions: [demoId, other, third].map((id, index) => ({
          id,
          project_id: '1',
          title: '测试执行 ' + index,
          status: 'completed',
          last_seq: '10',
          agent: 'test',
        })),
      })
    if (url.pathname.endsWith('/events'))
      return ok({ events, last_seq: '10', has_more: false, status: 'completed' })
    if (url.pathname.endsWith('/graph')) {
      if (account === 'b@example.test')
        return route.fulfill({ status: 404, json: { code: 'NOT_FOUND' } })
      if (denied) return route.fulfill({ status: 401, json: { code: 'UNAUTHORIZED' } })
      const g = project(events)
      if (url.pathname.includes(other)) {
        await new Promise((resolve) => setTimeout(resolve, 400))
        g.nodes[1].label = '过期回执'
      }
      if (url.pathname.includes(third)) {
        g.nodes[1].label = '第三次执行'
        g.status = 'failed'
      }
      return ok(g)
    }
    return route.abort()
  })
  async function login(email: string) {
    await page.getByLabel('邮箱').fill(email)
    await page.getByLabel('密码').fill('test-not-real')
    await page.getByRole('button', { name: '登录' }).click()
  }
  await page.goto('./#/projects/')
  await login('a@example.test')
  await expect(page.getByRole('heading', { name: '示例项目' })).toBeVisible()
  await expect(page.locator('.trace-card')).toHaveCount(0)
  await page.getByText('测试执行 0').click()
  await expect(page.locator('.trace-card')).toHaveCount(6)
  await page.getByText('测试执行 1').click()
  await page.getByText('测试执行 2').click()
  await expect(page.locator('.inspector h2')).toHaveText('第三次执行')
  await expect(page.locator('.trace-card.root')).toContainText('失败')
  await expect(page).toHaveURL(new RegExp('projects/1/' + third + '$'))
  expect(await page.evaluate(() => [localStorage.length, sessionStorage.length])).toEqual([0, 0])
  await page.reload()
  await expect(page.locator('.trace-card')).toHaveCount(0)
  await login('b@example.test')
  await expect(page.getByText(/执行不存在或无访问权限/)).toBeVisible()
  await expect(page.locator('.trace-card')).toHaveCount(0)
  await page.reload()
  denied = true
  await login('a@example.test')
  await expect(page.getByText(/登录已过期/)).toBeVisible()
  await expect(page.locator('.trace-card')).toHaveCount(0)
})

test('paused timeline stays at six until explicitly following again', async ({ page }) => {
  let send!: () => void
  const later = new Promise<void>((resolve) => {
    send = resolve
  })
  await page.route('**/api/v1/**', async (route) => {
    const url = new URL(route.request().url())
    const ok = (data: unknown) => route.fulfill({ json: { code: 'SUCCESS', data } })
    if (url.pathname.endsWith('/login')) return ok({ access_token: 'temporary' })
    if (url.pathname.endsWith('/projects')) return ok([{ id: 1, name: '演示项目' }])
    if (url.pathname.endsWith('/trace-sessions')) return ok({ sessions: [] })
    if (url.pathname.endsWith('/graph')) return ok(project(events.slice(0, 6)))
    if (url.pathname.endsWith('/stream')) return route.fulfill({ status: 404 })
    if (url.searchParams.get('after_seq') === '0')
      return ok({ events: events.slice(0, 6), last_seq: '6', has_more: false })
    await later
    return ok({ events: events.slice(6), last_seq: '10', has_more: false })
  })
  await page.goto('./#/projects/1/' + demoId)
  await page.getByLabel('邮箱').fill('a@example.test')
  await page.getByLabel('密码').fill('test-not-real')
  await page.getByRole('button', { name: '登录' }).click()
  await page.getByRole('button', { name: '调用视图' }).click()
  await page.getByLabel('回放到第 6 条').click()
  send()
  await expect(page.getByText('回到最新 +4')).toBeVisible()
  await expect(page.getByText('尚无调用关系')).toBeVisible()
  await page.getByText('回到最新 +4').click()
  await expect(page.locator('.react-flow__edge')).toHaveCount(1)
})

test('new users can register, sign in and open their first project', async ({ page }) => {
  const credentials = { email: 'new@example.test', password: 'test-only-123' }
  const calls: string[] = []
  await page.route('**/api/v1/**', async (route) => {
    const req = route.request()
    const path = new URL(req.url()).pathname
    const ok = (data: unknown) => route.fulfill({ json: { code: 'SUCCESS', data } })
    if (req.method() === 'POST') calls.push(path)
    if (path.endsWith('/auth/register')) {
      expect(req.postDataJSON()).toEqual({ ...credentials, username: '新用户' })
      return ok({ id: 17 })
    }
    if (path.endsWith('/auth/login')) {
      expect(req.postDataJSON()).toEqual(credentials)
      return ok({ access_token: 'temporary' })
    }
    expect(req.headers().authorization).toBe('Bearer temporary')
    if (path.endsWith('/projects')) {
      if (req.method() === 'GET') return ok([])
      expect(req.postDataJSON()).toEqual({ name: '第一个项目' })
      return ok({ id: 71, name: '第一个项目' })
    }
    if (/\/(tasks|repositories|imports)$/.test(path)) return ok({ items: [], total: 0 })
    if (path.endsWith('/projects/71/trace-sessions')) return ok({ sessions: [] })
    return route.abort()
  })
  await page.goto('./#/projects/1/' + demoId)
  await page.getByRole('button', { name: '注册账号' }).click()
  await page.getByLabel('用户名').fill('新用户')
  await page.getByLabel('邮箱').fill(credentials.email)
  await page.getByLabel('密码').fill('abc')
  await page.getByRole('button', { name: '注册并登录' }).click()
  await expect(page.getByRole('alert')).toContainText('8–72 字节')
  expect(calls).toHaveLength(0)
  await page.getByLabel('密码').fill(credentials.password)
  await page.getByRole('button', { name: '注册并登录' }).click()
  await page.getByLabel('项目名称').fill('  第一个项目  ')
  await page.getByRole('button', { name: '创建项目' }).click()
  await expect(page).toHaveURL(/#\/projects\/71$/)
  await expect(page.getByText(/尚无执行记录。新建执行后/)).toBeVisible()
  await page.getByRole('button', { name: '查看 Agent 接入步骤' }).click()
  await expect(page.getByRole('dialog')).toContainText('项目 #71')
  expect(calls).toEqual(['/api/v1/auth/register', '/api/v1/auth/login', '/api/v1/projects'])
  expect(await page.evaluate(() => [localStorage.length, sessionStorage.length])).toEqual([0, 0])
})

test('a signed-in user with no projects gets a clear denial for a private deep link', async ({
  page,
}) => {
  const paths: string[] = []
  await page.route('**/api/v1/**', async (route) => {
    const path = new URL(route.request().url()).pathname
    paths.push(path)
    const ok = (data: unknown) => route.fulfill({ json: { code: 'SUCCESS', data } })
    if (path.endsWith('/login')) return ok({ access_token: 'second-user' })
    if (path.endsWith('/projects')) return ok([])
    return route.abort()
  })
  await page.goto('./#/projects/9/' + demoId)
  await page.getByLabel('邮箱').fill('b@example.test')
  await page.getByLabel('密码').fill('test-not-real')
  await page.getByRole('button', { name: '登录' }).click()
  await expect(page.getByRole('alert')).toContainText('无访问权限')
  await expect(page.getByText('创建第一个项目')).toBeVisible()
  await expect(page.locator('.trace-card')).toHaveCount(0)
  expect(paths).toEqual(['/api/v1/auth/login', '/api/v1/projects'])
})
