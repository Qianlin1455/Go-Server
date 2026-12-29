// Opt in only on a disposable loopback installation. Creates its own account,
// two projects, one task, a real public GitHub import and an MCP execution.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { join, isAbsolute } from 'node:path'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { chromium } from '@playwright/test'

const {
  GO_SERVER_API: origin,
  WORKSPACE_TEST_MCP: binary,
  WORKSPACE_TEST_REPOSITORY: repository,
  PLAYWRIGHT_EXECUTABLE_PATH: executablePath,
  WORKSPACE_TEST_SHOTS: shots,
} = process.env
if (
  process.env.WORKSPACE_DISPOSABLE !== 'yes' ||
  !/^http:\/\/127\.0\.0\.1:\d+$/.test(origin) ||
  !binary ||
  !isAbsolute(binary) ||
  !repository ||
  !/^[-\w]+\/[-.\w]+$/.test(repository)
)
  throw Error('请按工作台手册配置可丢弃的服务地址、绝对路径 MCP 和小型公开仓库。')
const username = 'review' + randomUUID().slice(0, 8)
const email = username + '@example.test'
const password = randomUUID()
let token
async function read(path) {
  const response = await fetch(origin + '/api/v1' + path, {
    redirect: 'error',
    headers: { Authorization: 'Bearer ' + token },
  })
  if (!response.ok) throw Error('Check failed at ' + path + ' (' + response.status + ')')
  return (await response.json()).data
}

async function connect(project, sid) {
  const { user_id } = await read('/users/me')
  const queue = await mkdtemp(join(tmpdir(), 'go-workspace-mcp-'))
  const proc = spawn(binary, [], {
    windowsHide: true,
    env: {
      ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
      TRACE_QUEUE_DIR: queue,
      TRACE_PROJECT_ID: project,
      TRACE_TOKEN: token,
      TRACE_USER_ID: String(user_id),
      TRACE_API_URL: origin,
    },
    stdio: ['pipe', 'pipe', 'ignore'],
  })
  const lines = createInterface({ input: proc.stdout })[Symbol.asyncIterator]()
  let id = 0
  function send(message) {
    proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n')
  }
  async function rpc(method, params) {
    const request = ++id
    send({ id: request, method, params })
    const ctrl = AbortSignal.timeout(15000)
    while (true) {
      const result = await Promise.race([
        lines.next(),
        once(ctrl, 'abort').then(() => {
          throw Error('MCP timed out')
        }),
      ])
      if (result.done) throw Error('MCP disconnected')
      const packet = JSON.parse(result.value)
      if (packet.id !== request) continue
      if (packet.error) throw Error('MCP request failed')
      return packet.result
    }
  }
  const exit = once(proc, 'exit')
  const close = async () => {
    proc.stdin.end()
    const [code] = await exit
    assert.equal(code, 0)
  }
  try {
    await rpc('initialize', {
      protocolVersion: '2025-11-25',
      capabilities: {},
      clientInfo: { name: 'workspace-test', version: '1' },
    })
    send({ method: 'notifications/initialized' })
  } catch (error) {
    await close()
    throw error
  }
  return {
    close,
    async call(name, args, seq) {
      const result = await rpc('tools/call', { name, arguments: { ...args, session_id: sid } })
      const receipt = result.structuredContent
      if (receipt?.delivery !== 'committed') throw Error(name + ' failed: ' + receipt?.code)
      assert.equal(receipt.session_id, sid)
      assert.equal(receipt.seq, String(seq))
    },
  }
}
const browser = await chromium.launch({ executablePath: executablePath || undefined })
const page = await browser.newPage({ viewport: { width: 1007, height: 848 }, reducedMotion: 'reduce' })
page.setDefaultTimeout(12000)
const errors = []
page.on('pageerror', (error) => errors.push(error.name))
const button = (name) => page.getByRole('button', { name, exact: true })
const popup = page.getByRole('dialog')
async function shot(name) {
  if (shots)
    await page.screenshot({ path: join(shots, 'workspace-' + name + '.png'), animations: 'disabled' })
}
let mcp
try {
  await page.goto(origin + '/app/')
  await page.getByRole('heading', { name: '项目工作区' }).waitFor()
  await shot('entrance')
  await button('注册账号').click()
  await page.getByLabel('用户名').fill(username)
  await page.getByLabel('邮箱').fill(email)
  await page.getByLabel('密码').fill(password)
  const login = page.waitForResponse((r) => r.url() === origin + '/api/v1/auth/login')
  await button('注册并登录').click()
  token = (await (await login).json()).data.access_token
  await page.getByLabel('项目名称').fill('接口联调')
  await button('创建项目').click()
  await page.getByRole('heading', { name: '接口联调' }).waitFor()
  await button('新建项目').click()
  await popup.getByLabel('项目名称').fill('公开仓库阅读')
  await popup.getByLabel(/项目描述/).fill('验证从源码导入、任务拆解到证据复盘的完整流程。')
  await popup.getByRole('button', { name: '创建项目' }).click()
  await page.getByRole('heading', { name: '公开仓库阅读' }).waitFor()
  const project = page.url().split('/').at(-1)
  const base = '/projects/' + project
  assert.match(project, /^\d+$/)
  await button('创建任务').click()
  await popup.getByLabel('任务标题').fill('梳理仓库入口')
  await popup.getByLabel(/任务描述/).fill('核对入口文件和导入时的版本是否一致。')
  await popup.getByRole('button', { name: '创建任务' }).click()
  await page.getByText('梳理仓库入口', { exact: true }).waitFor()
  await page.getByRole('link', { name: '任务管理' }).click()
  await button('标为进行中').click()
  await button('移回待处理').waitFor()
  await shot('tasks')
  const task = (await read(base + '/tasks')).items[0]
  assert.equal(task.status, 'doing')
  assert.equal(task.version, 2)
  console.log('Registered. Created two projects, task and status audit.')
  await page.getByRole('link', { name: '项目概览' }).click()
  await button('导入仓库').click()
  await popup.getByLabel('GitHub 仓库地址').fill('https://github.com/' + repository)
  await shot('binding')
  const binding = page.waitForResponse(
    (r) => r.request().method() === 'POST' && r.url().endsWith('/repositories'),
    { timeout: 25000 },
  )
  await popup.getByRole('button', { name: '绑定并导入' }).click()
  const bound = await binding
  if (!bound.ok()) throw Error('GitHub binding failed: ' + (await bound.json()).code)
  await page.locator('.repo-job').first().waitFor({ timeout: 20000 })
  await Promise.race([
    button('用此版本执行').waitFor({ timeout: 150000 }),
    page.locator('.repo-failure').waitFor({ timeout: 150000 }),
  ])
  if (await page.locator('.repo-failure').count()) throw Error('Import failed')
  await shot('imported')
  const job = (await read(base + '/imports?status=succeeded')).items[0]
  assert.equal(job.status, 'succeeded')
  const files = await read(
    base + '/source-files?import_job_id=' + job.id + '&revision_sha=' + job.revision_sha,
  )
  assert.ok(files.total > 0)
  const file = files.items.find((item) => item.path === 'index.html') || files.items[0]
  console.log('Imported', files.total, 'files from', repository, 'at', job.revision_sha.slice(0, 8))
  await button('用此版本执行').click()
  await popup.getByLabel(/关联任务/).selectOption(String(task.id))
  const title = '检查导入的入口文件与提交版本'
  assert.equal(await popup.getByLabel('根节点标题').inputValue(), task.title)
  await popup.getByLabel('根节点标题').fill(title)
  await popup.getByLabel('Agent 名称').fill('MCP 验收')
  assert.equal(await popup.getByLabel(/源码版本/).inputValue(), String(job.id))
  await shot('launch')
  await popup.getByRole('button', { name: '开始执行' }).click()
  await page.locator('.trace-card.root').filter({ hasText: title }).waitFor()
  await page.getByText('实时连接', { exact: true }).waitFor()
  const sid = page.url().split('/').at(-1)
  const session = base + '/trace-sessions/' + sid
  const graph = await read(session + '/graph')
  assert.equal(graph.task_id, String(task.id))
  assert.equal(graph.import_job_id, String(job.id))
  assert.equal(graph.revision_sha, job.revision_sha)
  assert.equal(graph.nodes.length, 1)
  await shot('root')
  await page.locator('.first-agent').click()
  const prompt = await popup.locator('.prompt-sample').textContent()
  assert.ok(prompt.includes(sid) && prompt.includes('parent_id=root') && !prompt.includes(token))
  await popup.getByTitle('关闭').click()
  console.log('Created a custom root, with task and matching snapshot.')
  mcp = await connect(project, sid)
  await mcp.call(
    'trace_node',
    { id: 'inspect', parent_id: 'root', kind: 'feature', label: '核对已导入版本' },
    2,
  )
  await page.locator('.trace-card.feature').waitFor()
  const content = await read(base + '/source-files/' + file.file_id)
  assert.equal(content.revision_sha, job.revision_sha)
  assert.ok(content.content.length > 0)
  await mcp.call(
    'trace_node',
    {
      id: 'source',
      parent_id: 'inspect',
      kind: 'file',
      label: file.path,
      path: file.path,
      action: 'read',
      line_start: 1,
      line_end: 1,
    },
    3,
  )
  await page.locator('.trace-card.file').waitFor()
  await page.getByLabel('回放到第 1 条').click()
  await mcp.call(
    'trace_check',
    {
      node_id: 'inspect',
      name: '快照校验',
      result: 'passed',
      summary: '文件内容非空，文件和导入任务的源码版本相同。',
    },
    4,
  )
  await mcp.call('trace_progress', { id: 'inspect', status: 'done' }, 5)
  await mcp.call(
    'trace_finish',
    { outcome: 'completed', summary: '已读取固定版本文件并核对提交编号。' },
    6,
  )
  await page.getByText(/回到最新 \+5/).waitFor()
  assert.equal(await page.locator('.trace-card').count(), 1)
  await page.getByText(/回到最新/).click()
  await page.locator('.trace-card.file').dblclick()
  await page.locator('mark').first().waitFor()
  await shot('source')
  if (process.env.WORKSPACE_TEST_ASK === 'yes') {
    const send = button('提问')
    const consent = page.locator('.chat-permission input')
    await page.getByLabel('节点问题').fill('这个文件开头的代码起什么作用？')
    assert(await send.isDisabled())
    await consent.check()
    const before = performance.now()
    await send.click()
    await Promise.race([
      page.locator('.answer:not(.streaming) .citation').first().waitFor({ timeout: 100000 }),
      page.locator('.node-chat .chat-notice').waitFor({ timeout: 100000 }),
    ])
    assert(!(await consent.isChecked()))
    const citation = page.locator('.citation .candidate').first()
    assert(await citation.isVisible(), 'No verified citation for imported version')
    assert((await citation.innerText()).includes(job.revision_sha.slice(0, 8)))
    await citation.click()
    await page.locator('mark').first().waitFor()
    await shot('verified-answer')
    console.log(
      'Verified an answer and reference for this import after',
      Math.round(performance.now() - before),
      'ms',
    )
  }
  await page.getByTitle('关闭', { exact: true }).click()
  await page.getByText(/任务证据与复盘 #/).click()
  await popup.getByRole('radio').first().check()
  await popup.getByText('提交证据', { exact: true }).click()
  await popup.getByText('确认提交证据').click()
  await popup.getByText(/证据已提交/).waitFor()
  await popup.getByRole('button', { name: '完成任务', exact: true }).click()
  await popup.getByText('确认完成任务').click()
  await popup.getByText('进行中 v2 → 已完成 v3').waitFor()
  await popup.getByTitle('关闭').click()
  await page.getByRole('link', { name: '工作区', exact: true }).click()
  await page.locator('.workspace').getByText('已完成', { exact: true }).waitFor()
  await page.locator('.session-row').getByText(title, { exact: true }).waitFor()
  await page.getByText('最近导入', { exact: true }).waitFor()
  await shot('overview')
  await page.setViewportSize({ width: 390, height: 844 })
  await shot('mobile')
  await page.getByRole('link', { name: '任务管理' }).click()
  await page.getByRole('link', { name: '关联执行' }).click()
  await page.locator('.session-row').getByText(title, { exact: true }).waitFor()
  assert.equal((await read(session + '/graph')).status, 'completed')
  assert.equal((await read(base + '/tasks')).items[0].status, 'done')
  assert.deepEqual(errors, [])
  console.log('MCP reports #2–6, SSE replay, fixed source and confirmed evidence audit v3 passed.')
} catch (err) {
  if (token) await shot('debug')
  throw err
} finally {
  await browser.close()
  if (mcp) await mcp.close()
}
