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
