// Opt-in only. Creates a NEW session in the supplied disposable test project.
// No password or access token is written to the console, browser storage or test reports.
import { strict as assert } from 'node:assert'
import { randomUUID } from 'node:crypto'
import { chromium } from '@playwright/test'
import { preview } from 'vite'
import fixture from '../../docs/Go-Server-v2.0-trace-demo.json' with { type: 'json' }

const {
  GO_SERVER_API: origin,
  WEB_TEST_EMAIL: email,
  WEB_TEST_OTHER_EMAIL: other,
  WEB_TEST_PASSWORD: password,
  WEB_TEST_PROJECT: project,
  PLAYWRIGHT_EXECUTABLE_PATH: executablePath,
  WEB_TEST_TRANSPORT: mode,
} = process.env
if (
  !/^http:\/\/127\.0\.0\.1:\d+$/.test(origin) ||
  !/^\d+$/.test(project) ||
  !email ||
  !password ||
  !other ||
  !['poll', 'sse'].includes(mode)
) {
  throw Error('需要专用本地服务、测试项目、两个测试账号及 poll 或 sse 模式，详见工作台手册。')
}
const sid = randomUUID()
const base = '/projects/' + project + '/trace-sessions/' + sid
const measure = process.env.WEB_TEST_BENCHMARK === '1'
let token
async function write(path, method, body) {
  const response = await fetch(origin + '/api/v1' + path, {
    method,
    redirect: 'error',
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: 'Bearer ' + token } : {}),
    },
    body: JSON.stringify(body),
  })
  if (!response.ok) throw new Error('Test API returned HTTP ' + response.status + ' on ' + path)
  return response.status === 204 ? null : (await response.json()).data
}
token = (await write('/auth/login', 'POST', { email, password })).access_token
const events = structuredClone(fixture.events)
events[0].payload.agent = 'Playwright'
if (!measure) {
  const target = await write('/projects/' + project + '/tasks', 'POST', {
    title: '工作台联调 ' + sid.slice(0, 8),
  })
  await write('/tasks/' + target.id + '/status', 'PATCH', { version: target.version, status: 'doing' })
  events[0].payload.task_id = target.id
} else events[0].payload.title = '浏览器可见更新延迟 · ' + mode
if (process.env.WEB_TEST_IMPORT_ID)
  events[0].payload.import_job_id = Number(process.env.WEB_TEST_IMPORT_ID)
await write(base, 'PUT', events[0])
for (const event of events.slice(1, 6)) await write(base + '/events', 'POST', event)
const port = mode === 'sse' ? 4198 : 4200
const server = await preview({ preview: { host: '127.0.0.1', port, strictPort: true } })
const browser = await chromium.launch({ executablePath: executablePath || undefined })
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 920 } })
  page.setDefaultTimeout(10000)
  const errors = []
  page.on('pageerror', (error) => errors.push(error.name))
  async function login(account) {
    await page.getByLabel('邮箱').fill(account)
    await page.getByLabel('密码').fill(password)
    await page.getByRole('button', { name: '登录' }).click()
  }
  await page.goto('http://127.0.0.1:' + port + '/app/#/projects/' + project + '/' + sid)
  await login(email)
  await page.getByText(mode === 'sse' ? '实时连接' : '轮询中', { exact: true }).waitFor()
  if (measure) {
    const timings = []
    for (let i = 0; i < 28; i++) {
      const name = '延迟采样 #' + (i + 1)
      const event = {
        v: 1,
        type: 'check.reported',
        operation_id: 'measure-' + i,
        payload: { node_id: 'evidence', name, result: 'not_run', summary: '测试同步延迟，无测试输出。' },
      }
      const started = performance.now()
      const receipt = await write(base + '/events', 'POST', event)
      await page.waitForFunction(
        ({ seq, name }) => {
          const last = document.querySelector('.inspector .check:last-child b')
          if (
            last?.textContent !== name ||
            document.querySelector('.timeline code')?.textContent !== seq + ' / ' + seq
          )
            return false
          return new Promise((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))),
          )
        },
        { seq: receipt.seq, name },
      )
      const elapsed = performance.now() - started
      if (i >= 3) timings.push(Math.round(elapsed))
      assert.equal(
        await page.locator('.connection').textContent(),
        mode === 'sse' ? '实时连接' : '轮询中',
      )
    }
    await write(base + '/events', 'POST', {
      ...events[9],
      payload: { outcome: 'completed', summary: '已记录浏览器更新耗时。' },
    })
    const sorted = [...timings].sort((a, b) => a - b)
    const quantile = (q) => sorted[Math.ceil(sorted.length * q) - 1]
    assert.deepEqual(errors, [])
    console.log(
      JSON.stringify({
        chromium: browser.version(),
        mode,
        warmup: 3,
        samplesMs: timings,
        P50: quantile(0.5),
        P95: quantile(0.95),
      }),
    )
  } else {
    await page.getByRole('button', { name: '调用视图' }).click()
    await page.getByText('尚无调用关系').waitFor()
    if (mode === 'sse') await new Promise((resolve) => setTimeout(resolve, 31000))
    const timings = []
    for (let n = 7; n <= 10; n++) {
      if (n === 10)
        events[9].payload.summary =
          '工作台浏览器联调：第 6 条还没有调用关系，第 7 条收到调用连线，第 9 条功能已完成。示例中的问答回归测试未运行。'
      const started = performance.now()
      const receipt = await write(base + '/events', 'POST', events[n - 1])
      assert.equal(receipt.seq, String(n))
      await page.getByText(n + ' / ' + n, { exact: true }).waitFor()
      if (n === 7) await page.locator('.react-flow__edge').waitFor()
      await page.evaluate(
        () =>
          new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
      )
      timings.push(Math.round(performance.now() - started))
    }
    await page.getByLabel('回放到第 6 条').click()
    await page.getByText('尚无调用关系').waitFor()
    await page.getByLabel('回放到第 7 条').click()
    await page.locator('.react-flow__edge').click()
    await page.getByText('L86', { exact: true }).waitFor()
    console.log(
      JSON.stringify({
        mode,
        idleBeforeAppendSeconds: mode === 'sse' ? 31 : 0,
        requestToFrameMs: timings,
      }),
    )
    if (process.env.WEB_TEST_IMPORT_ID) {
      await page.getByText('查看源码与提问').click()
      await page.locator('mark').filter({ hasText: 'h.svc.Ask' }).waitFor()
      if (process.env.WEB_TEST_AI_DISABLED === '1') {
        await page.getByLabel('节点问题').fill('什么情况下跳过模型调用？')
        await page.getByRole('button', { name: '提问', exact: true }).click()
        await page.getByText(/尚未配置模型/).waitFor()
      }
      await page.getByTitle('关闭', { exact: true }).click()
      await page.locator('.trace-card.symbol').click()
      await page.getByText('查看源码与提问').click()
      const earlyReturns = page.locator('mark').filter({ hasText: 'insufficientAnswer' })
      await earlyReturns.first().waitFor()
      assert.equal(await earlyReturns.count(), 2)
      assert.equal(await page.locator('mark').count(), 24)
      await page.getByTitle('关闭', { exact: true }).click()
      console.log('Verified Handler L86 and Service L40–63')
    }
    await page.getByText(/回到最新/).click()
    await page.getByText(/任务证据与复盘 #/).click()
    const modal = page.getByRole('dialog')
    const finish = modal.getByRole('button', { name: '完成任务', exact: true })
    await finish.waitFor()
    assert(await finish.isDisabled())
    assert(await modal.getByRole('radio').first().isDisabled())
    await modal.getByRole('radio').nth(1).check()
    await modal.getByText('提交证据', { exact: true }).click()
    await modal.getByText('确认提交证据').click()
    await modal.getByText(/证据已提交/).waitFor()
    await finish.click()
    await modal.getByText('确认完成任务').click()
    await modal.getByText('进行中 v2 → 已完成 v3').waitFor()
    console.log(
      'Verified task #' +
        events[0].payload.task_id +
        ' with experiment evidence and version 2 to 3 audit',
    )
    await page.reload()
    await login(other)
    await page.getByText(/无访问权限/).waitFor()
    assert.equal(await page.locator('.trace-card').count(), 0)
    assert.deepEqual(errors, [])
    console.log('Other account denied')
  }
} finally {
  await browser.close()
  await server.close()
}
