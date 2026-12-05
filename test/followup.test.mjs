// 追问接口与提示词测试（PD-03 DST-113/114/115/116）。
// 工作目录：containers/dsh-projdict（先 pnpm build，再 pnpm test）。

import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer, request as httpRequest } from 'node:http'
import { MAX_BODY_BYTES } from '../lib/explain.js'
import {
  FOLLOWUP_PATH, MAX_FOLLOWUPS, buildFollowupPrompt, createFollowupHandler, parseFollowupRequest, runFollowup,
} from '../lib/followup.js'
import { FOLLOWUP_PATH as CLIENT_FOLLOWUP_PATH } from '../lib/client/api.js'
import {
  copyWorkspace, createDeps, createFakeFs, createStubLlm, messagesFromTurns,
} from './support/workspace.mjs'

const gate = {
  requestRejection({ headers }) {
    const origin = typeof headers.origin === 'string' ? headers.origin : undefined
    if (origin === 'null') return 403
    if (origin !== undefined && origin !== `http://${headers.host}`) return 403
    if (!String(headers.cookie ?? '').includes('session=ok')) return 401
    return undefined
  },
}

const VALID = {
  sessionId: 'session-1',
  text: 'token',
  insideCodeBlock: false,
  messageText: '先过一个 lease 再写入',
  kind: '文档术语',
  projectSense: '本项目里指认证模块签发的短期访问凭证',
  generalSense: 'LLM 语境下指文本单元；认证语境下指凭证',
  evidence: [{ type: '文件', location: 'src/auth/token.ts:12' }],
  question: '它在代码里怎么用？',
  history: [{ question: '它属于哪个模块？', answer: '认证模块。' }],
}

test('DST-115 追问路由路径与 Client 端一致', () => {
  assert.equal(FOLLOWUP_PATH, CLIENT_FOLLOWUP_PATH)
})

test('DST-116 parseFollowupRequest：合法请求被接受，历史最多两轮、问题与选区有上限', () => {
  const parsed = parseFollowupRequest(VALID)
  assert.notEqual(parsed, null)
  assert.equal(parsed.kind, '文档术语')
  assert.equal(parsed.question, '它在代码里怎么用？')
  assert.equal(parsed.history.length, 1)

  const tooManyHistory = {
    ...VALID,
    history: [
      { question: 'q1', answer: 'a1' },
      { question: 'q2', answer: 'a2' },
      { question: 'q3', answer: 'a3' },
    ],
  }
  assert.equal(parseFollowupRequest(tooManyHistory).history.length, MAX_FOLLOWUPS)

  assert.equal(parseFollowupRequest({ ...VALID, question: '   ' }), null)
  assert.equal(parseFollowupRequest({ ...VALID, question: '问'.repeat(501) }), null)
  assert.equal(parseFollowupRequest({ ...VALID, text: '' }), null)
  assert.equal(parseFollowupRequest({ ...VALID, text: '字'.repeat(2001) }), null)
  assert.equal(parseFollowupRequest({ ...VALID, kind: '未知类型' }), null)
  assert.equal(parseFollowupRequest({ ...VALID, insideCodeBlock: 'false' }), null)
  assert.equal(parseFollowupRequest(null), null)
})

test('DST-116 非法依据被丢弃，合法依据保留；messageText 截到 2000 字', () => {
  const parsed = parseFollowupRequest({
    ...VALID,
    messageText: 'x'.repeat(2500),
    evidence: [
      { type: '文件', location: 'src/a.ts:1' },
      { type: '未知', location: 'src/b.ts:2' },
      { type: '文件', location: '' },
      null,
    ],
  })
  assert.equal(parsed.messageText.length, 2000)
  assert.deepEqual(parsed.evidence, [{ type: '文件', location: 'src/a.ts:1' }])
})

test('DST-113 buildFollowupPrompt：带选中内容、首答、依据定位、项目上下文、历史与本次问题', () => {
  const { system, prompt } = buildFollowupPrompt({
    selection: 'token',
    kind: '文档术语',
    projectSense: '短期访问凭证',
    generalSense: '文本单元',
    evidence: [{ type: '文件', location: 'src/auth/token.ts:12' }],
    entries: [
      { id: 1, kind: '术语表', location: '.dsh/glossary.md', text: '项目义：凭证' },
      { id: 2, kind: '项目元文件', location: 'README.md', text: '认证模块' },
    ],
    history: [{ question: '属于哪个模块？', answer: '认证模块。' }],
    question: '怎么刷新？',
  })
  assert.match(system, /追问助手/)
  assert.match(system, /不要编造/)
  assert.match(prompt, /【选中内容】\ntoken/)
  assert.match(prompt, /【首答·项目义】\n短期访问凭证/)
  assert.match(prompt, /【首答·通用义】\n文本单元/)
  assert.match(prompt, /【首答依据】\n- 文件 · src\/auth\/token\.ts:12/)
  assert.match(prompt, /\[1\]（术语表 · \.dsh\/glossary\.md）/)
  assert.match(prompt, /【此前的追问】/)
  assert.match(prompt, /【本次追问】\n怎么刷新？/)
})

test('DST-113 追问复用项目上下文：真实文件服务下提示词含定义位置与条目编号', async () => {
  const root = copyWorkspace('W1')
  const fs = createFakeFs()
  const session = messagesFromTurns(['看一下 resolveWorkspaceScope'], root)
  const llm = createStubLlm('它在 src/sandbox/scope.ts 中定义。')
  const { deps } = createDeps({
    sessions: { get: () => session },
    workingDirectory: { get: () => root },
    fs,
    llm,
  })
  await runFollowup(
    {
      request: { ...VALID, text: 'resolveWorkspaceScope', kind: '代码标识符' },
      signal: new AbortController().signal,
      emit: () => {},
    },
    deps,
  )
  const prompt = llm.calls[0].messages[0].content[0].text
  assert.match(prompt, /src\/sandbox\/scope\.ts:41/)
  assert.match(prompt, /（定义上下文 · src\/sandbox\/scope\.ts:41）/)
})

test('DST-114 runFollowup：逐段 answer，最后 answer-done；使用追问用途且不产生解释事件', async () => {
  const llm = createStubLlm('它在认证模块里签发，刷新时重新申请。', { chunks: ['它在认证模块里', '签发，刷新时重新申请。'] })
  const { deps, events } = createDeps({ llm })
  const controller = new AbortController()
  await runFollowup(
    { request: VALID, signal: controller.signal, emit: event => events.push(event) },
    deps,
  )
  assert.deepEqual(events.map(event => event.type), ['answer', 'answer', 'answer-done'])
  assert.equal(events[0].delta + events[1].delta, '它在认证模块里签发，刷新时重新申请。')
  assert.equal(events[2].answer, '它在认证模块里签发，刷新时重新申请。')
  assert.equal(events.some(event => event.type === 'done'), false)
  assert.equal(llm.calls[0].purpose, 'dsh-projdict.followup')
  assert.equal(llm.calls[0].maxTokens, 400)
})

test('DST-114 追问失败：只发 error，不发 answer-done；中止不发事件', async () => {
  const failed = createDeps({ switches: { modelFail: true } })
  await runFollowup(
    { request: VALID, signal: new AbortController().signal, emit: event => failed.events.push(event) },
    failed.deps,
  )
  assert.equal(failed.events.length, 1)
  assert.equal(failed.events[0].type, 'error')
  assert.match(failed.events[0].message, /追问调用失败/)

  const empty = createDeps({ llm: createStubLlm('   ') })
  await runFollowup(
    { request: VALID, signal: new AbortController().signal, emit: event => empty.events.push(event) },
    empty.deps,
  )
  assert.equal(empty.events.some(event => event.type === 'answer-done'), false)
  const emptyError = empty.events.find(event => event.type === 'error')
  assert.notEqual(emptyError, undefined)
  assert.match(emptyError.message, /没有返回内容/)

  const aborted = createDeps()
  const controller = new AbortController()
  controller.abort()
  await runFollowup(
    { request: VALID, signal: controller.signal, emit: event => aborted.events.push(event) },
    aborted.deps,
  )
  assert.deepEqual(aborted.events, [])
})

test('DST-122 追问在途中止：挂起的模型收到中止，界面事件保持为空', async () => {
  const hanging = createDeps({ llm: createStubLlm('', { hang: true }) })
  const controller = new AbortController()
  const pending = runFollowup(
    { request: VALID, signal: controller.signal, emit: event => hanging.events.push(event) },
    hanging.deps,
  )
  setTimeout(() => controller.abort(), 20)
  await pending
  assert.deepEqual(hanging.events, [])
})

function post(port, method, headers, body) {
  const payload = typeof body === 'string' ? body : JSON.stringify(body)
  return new Promise((resolve, reject) => {
    const req = httpRequest({
      host: '127.0.0.1',
      port,
      path: FOLLOWUP_PATH,
      method,
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload), ...headers },
    }, (res) => {
      let text = ''
      res.setEncoding('utf8')
      res.on('data', (chunk) => { text += chunk })
      res.on('end', () => resolve({ status: res.statusCode, body: text, contentType: res.headers['content-type'] }))
    })
    req.on('error', reject)
    req.end(payload)
  })
}

async function startServer() {
  const seen = []
  const handler = createFollowupHandler(() => ({
    gate,
    async followup({ request, emit }) {
      seen.push(request)
      emit({ type: 'answer', delta: '答' })
      emit({ type: 'answer-done', answer: '答' })
    },
  }))
  const server = createServer(async (req, res) => {
    try { await handler(req, res) } catch (error) { res.destroy(error) }
  })
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve) })
  return {
    port: server.address().port,
    seen,
    close: () => new Promise((resolve) => { server.closeAllConnections?.(); server.close(resolve) }),
  }
}

test('DST-115 追问接口：正常 POST 返回 SSE；GET 405；未认证/跨站 403 且不触发追问', async () => {
  const { port, seen, close } = await startServer()
  try {
    const host = `127.0.0.1:${port}`
    const origin = `http://${host}`
    const cookie = { cookie: 'session=ok' }

    const ok = await post(port, 'POST', { host, origin, 'sec-fetch-site': 'same-origin', ...cookie }, VALID)
    assert.equal(ok.status, 200)
    assert.match(ok.contentType, /^text\/event-stream/)
    assert.match(ok.body, /event: answer\n/)
    assert.match(ok.body, /event: answer-done\n/)

    const get = await post(port, 'GET', { host, ...cookie }, '')
    assert.equal(get.status, 405)

    const noAuth = await post(port, 'POST', { host, origin }, VALID)
    assert.equal(noAuth.status, 403)

    const crossSite = await post(port, 'POST', { host, origin: `http://evil.example:${port}`, ...cookie }, VALID)
    assert.equal(crossSite.status, 403)

    const bad = await post(port, 'POST', { host, origin, ...cookie }, { ...VALID, question: '' })
    assert.equal(bad.status, 400)

    const huge = await post(port, 'POST', { host, origin, ...cookie }, 'x'.repeat(MAX_BODY_BYTES + 1))
    assert.equal(huge.status, 413)

    assert.equal(seen.length, 1)
  } finally {
    await close()
  }
})
