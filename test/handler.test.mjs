// 解释接口的集成测试：用假的连接围栏与解释编排驱动 lib/explain.js。
// HTTP 用 Node 真实的服务与套接字（临时端口），这样「实际监听端口」是真的，请求头也逐个可控。
// 工作目录：containers/dsh-projdict（先 pnpm build，再 pnpm test）。

import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer, request as httpRequest } from 'node:http'
import {
  MAX_BODY_BYTES, ROUTE_PATH, createExplainHandler, parseExplainRequest, readJsonBody,
} from '../lib/explain.js'
import { EXPLAIN_PATH, readEventStream } from '../lib/client/api.js'
import { resolveConfig } from '../lib/config.js'
import {
  copyWorkspace, createDeps, createFakeFs, createStubLlm, glossary, messagesFromTurns,
  request, resultOf, runOnce,
} from './support/workspace.mjs'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

/** 假的宿主连接围栏，行为照宿主那道仿：要连接凭证、Origin 不得与 Host 不同、`null` 拒绝。 */
const gate = {
  requestRejection({ headers }) {
    const origin = typeof headers.origin === 'string' ? headers.origin : undefined
    if (origin === 'null') return 403
    if (origin !== undefined && origin !== `http://${headers.host}`) return 403
    if (!String(headers.cookie ?? '').includes('session=ok')) return 401
    return undefined
  },
}

const VALID_BODY = { sessionId: 'session-1', text: 'token', insideCodeBlock: false, messageText: '先过一个 lease 再写入' }

/** 起一个带解释接口的真实服务，记录每次解释收到的请求。 */
async function startServer(options = {}) {
  const seen = []
  let release = null
  const handler = createExplainHandler(() => ({
    gate: 'gate' in options ? options.gate : gate,
    async explain({ request, signal, emit }) {
      seen.push(request)
      emit({ type: 'meta', degraded: false, workspace: { name: 'sample-ws', path: '/ws/sample-ws' } })
      if (options.hang) {
        await new Promise((resolve) => {
          signal.addEventListener('abort', () => resolve(), { once: true })
          release = resolve
        })
      }
      emit({ type: 'done', result: { text: request.text, kind: '文档术语', projectSense: '凭证', generalSense: '文本单元', evidence: [] , degraded: false } })
    },
  }))
  let settled = null
  const server = createServer(async (req, res) => {
    try { await handler(req, res) } finally { settled?.() }
  })
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve) })
  return {
    port: server.address().port,
    seen,
    release: () => release?.(),
    /** 处理函数这一次调用结束（它的 promise 落定）时兑现；只供单请求的用例使用。 */
    finished: () => new Promise((resolve) => { settled = resolve }),
    close: () => new Promise((resolve) => { server.closeAllConnections?.(); server.close(resolve) }),
  }
}

function post(port, headers, body = JSON.stringify(VALID_BODY)) {
  const payload = typeof body === 'string' ? body : JSON.stringify(body)
  return new Promise((resolve, reject) => {
    const req = httpRequest({
      host: '127.0.0.1', port, path: EXPLAIN_PATH, method: 'POST',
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

test.afterEach(async () => { await Promise.all(servers.map((s) => s.close())); servers.length = 0 })
const servers = []
async function server(options) { const s = await startServer(options); servers.push(s); return s }

test('DST-014 两道门：七种请求里只有两种进入解释处理，其余五种 403 且不触发解释', async () => {
  const { port, seen } = await server()
  const host = `127.0.0.1:${port}`
  const origin = `http://${host}`
  const cookie = { cookie: 'session=ok' }
  const cases = [
    { name: '正常同源', headers: { host, origin, 'sec-fetch-site': 'same-origin', ...cookie }, accepted: true },
    { name: '不带 Origin', headers: { host }, accepted: false },
    { name: '不带 Origin 但带宿主认可的连接凭证（桌面形态）', headers: { host, ...cookie }, accepted: true },
    { name: 'Origin: null', headers: { host, origin: 'null', ...cookie }, accepted: false },
    { name: '外部 Origin', headers: { host, origin: 'http://evil.example', ...cookie }, accepted: false },
    { name: 'Host 头的主机不是回环地址', headers: { host: `evil.example:${port}`, origin: `http://evil.example:${port}`, ...cookie }, accepted: false },
    { name: 'Origin 的端口与监听端口不同', headers: { host, origin: `http://127.0.0.1:${port + 1}`, ...cookie }, accepted: false },
  ]
  const results = []
  for (const item of cases) {
    const response = await post(port, item.headers)
    results.push({ name: item.name, status: response.status })
    if (item.accepted) {
      assert.equal(response.status, 200, item.name)
      assert.match(response.contentType, /^text\/event-stream/)
      assert.match(response.body, /event: meta\n/)
      assert.match(response.body, /event: done\n/)
    } else {
      assert.equal(response.status, 403, item.name)
      assert.deepEqual(JSON.parse(response.body), { error: 'forbidden' })
    }
  }
  // 进入解释处理的恰好是第 1、3 种；被拒的请求没有走到解释（也就没有读文件、没有调模型）。
  assert.deepEqual(results.map((r) => r.status), [200, 403, 200, 403, 403, 403, 403])
  assert.equal(seen.length, 2)
})

test('两道门加严的部分：同站而非同源、拿不到围栏、围栏拒绝（401 也按 403）', async () => {
  const normal = await server()
  const host = `127.0.0.1:${normal.port}`
  const cookie = { cookie: 'session=ok' }
  const sameSite = await post(normal.port, { host, origin: `http://${host}`, 'sec-fetch-site': 'same-site', ...cookie })
  assert.equal(sameSite.status, 403)
  const noCredential = await post(normal.port, { host, origin: `http://${host}` })
  assert.equal(noCredential.status, 403)
  assert.equal(normal.seen.length, 0)

  const gateless = await server({ gate: undefined })
  const refused = await post(gateless.port, { host: `127.0.0.1:${gateless.port}`, origin: `http://127.0.0.1:${gateless.port}`, 'sec-fetch-site': 'same-origin', ...cookie })
  assert.equal(refused.status, 403)
  assert.equal(gateless.seen.length, 0)
})

test('方法与请求体的校验：GET 405、超大 413、坏 JSON 与缺字段 400、多余字段被丢弃', async () => {
  const { port, seen } = await server()
  const host = `127.0.0.1:${port}`
  const headers = { host, cookie: 'session=ok' }

  const get = await new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, path: EXPLAIN_PATH, method: 'GET', headers }, (res) => {
      res.resume(); res.on('end', () => resolve(res.statusCode))
    })
    req.on('error', reject); req.end()
  })
  assert.equal(get, 405)

  const tooLarge = await post(port, headers, JSON.stringify({ ...VALID_BODY, text: 'x'.repeat(MAX_BODY_BYTES) }))
  assert.equal(tooLarge.status, 413)
  const badJson = await post(port, headers, '{not json')
  assert.equal(badJson.status, 400)
  for (const invalid of [
    { ...VALID_BODY, sessionId: '' },
    { ...VALID_BODY, text: '   ' },
    { ...VALID_BODY, text: 'x'.repeat(2001) },
    { ...VALID_BODY, insideCodeBlock: 'no' },
    [VALID_BODY],
  ]) {
    assert.equal((await post(port, headers, invalid)).status, 400)
  }
  assert.equal(seen.length, 0)

  // 请求体里夹带路径字段：被丢弃，解释只拿到四个字段。
  const extra = await post(port, headers, { ...VALID_BODY, cwd: 'C:/elsewhere', glossaryPath: '../outside.md' })
  assert.equal(extra.status, 200)
  assert.deepEqual(Object.keys(seen[0]).sort(), ['insideCodeBlock', 'messageText', 'sessionId', 'text'])
  assert.equal('cwd' in seen[0], false)
})

test('parseExplainRequest 与 readJsonBody：截断所在消息文字、空请求体当作空对象', async () => {
  assert.deepEqual(parseExplainRequest({ ...VALID_BODY, messageText: 'y'.repeat(5000) }).messageText.length, 2000)
  assert.equal(parseExplainRequest({ ...VALID_BODY, messageText: 42 }).messageText, '')
  assert.equal(parseExplainRequest(null), null)

  const { Readable } = await import('node:stream')
  // IncomingMessage 不设编码时吐的是 Buffer，夹具照此给块。
  assert.deepEqual(await readJsonBody(Readable.from([Buffer.from('{ "a": 1 }')])), { a: 1 })
  assert.deepEqual(await readJsonBody(Readable.from([])), {})
})

test('通道两端的路由路径一致', () => {
  assert.equal(ROUTE_PATH, EXPLAIN_PATH)
  assert.equal(EXPLAIN_PATH, '/plugins/dsh-projdict/explain')
})

test('readEventStream：跨块的事件拼得回来，CRLF 与残缺块不致乱序或抛错', async () => {
  const text = 'event: meta\ndata: {"type":"meta","degraded":false,"workspace":null}\n\n'
    + 'event: sense\ndata: {"type":"sense","delta":"项目义"}\n\n'
    + ': keep-alive comment\n\n'
    + 'event: done\r\ndata: {"type":"done","result":{"text":"t"}}\r\n\r\n'
  const bytes = new TextEncoder().encode(text)
  // 切成 7 字节一块，事件块会被切在任意位置。
  const chunks = []
  for (let i = 0; i < bytes.length; i += 7) chunks.push(bytes.slice(i, i + 7))
  const stream = new ReadableStream({
    start(controller) { for (const chunk of chunks) controller.enqueue(chunk); controller.close() },
  })
  const events = []
  await readEventStream(stream, (event) => events.push(event))
  assert.deepEqual(events.map((e) => e.type), ['meta', 'sense', 'done'])
  assert.equal(events[1].delta, '项目义')
})

test('DST-013 的通道部分：请求端断开时中止信号在 1 秒内触发，处理函数随之结束', async () => {
  const { port, finished } = await server({ hang: true })
  const host = `127.0.0.1:${port}`
  const started = Date.now()
  const client = httpRequest({
    host: '127.0.0.1', port, path: EXPLAIN_PATH, method: 'POST',
    headers: { host, cookie: 'session=ok', 'content-type': 'application/json', 'content-length': Buffer.byteLength(JSON.stringify(VALID_BODY)) },
  })
  client.on('error', () => {})
  client.end(JSON.stringify(VALID_BODY))
  await new Promise((resolve) => setTimeout(resolve, 150))
  // 对端在响应写到一半时断开。
  client.destroy()
  const outcome = await Promise.race([
    finished().then(() => '处理函数已结束'),
    new Promise((resolve) => { setTimeout(() => resolve('2 秒内未结束'), 2000) }),
  ])
  const elapsed = Date.now() - started
  assert.equal(outcome, '处理函数已结束')
  assert.ok(elapsed < 1500, `处理函数应在断开后 1 秒内结束，实际 ${elapsed} 毫秒`)
})

// ===== 一次解释的集成测试 =====
// 用假的文件服务、会话、工作目录与模型驱动 lib/explain.js 的 runExplain；
// 文件服务以真实 fixture 为后端，断言打在事件里。

/** 把 W1 绑定到一个假会话上，返回一次解释需要的全部假对象。 */
function wired(root, turns, answer, options = {}) {
  const fs = createFakeFs(options.fsOptions)
  const session = messagesFromTurns(turns, root)
  const llm = createStubLlm(answer, options.llmOptions)
  const { deps, events } = createDeps({
    sessions: { get: () => session },
    workingDirectory: { get: () => root },
    fs,
    llm,
    config: options.config,
    switches: options.switches,
  })
  return { fs, session, llm, deps, events }
}

function sessionEntries(events) {
  const meta = events.find(event => event.type === 'meta')
  return (meta?.context?.entries ?? []).filter(entry => entry.kind === '会话近轮')
}

test('DST-008 解释 resolveWorkspaceScope：依据含定义位置与片段，来源是代码标识符，模型恰好调 1 次', async () => {
  const root = copyWorkspace('W1')
  const answer = '项目义：解析出工作区根目录与可写目录\n通用义：解析沙箱作用域的函数\n依据：1'
  const wiredRun = wired(root, ['看一下 resolveWorkspaceScope'], answer)
  await runOnce(wiredRun.deps, wiredRun.events, request('resolveWorkspaceScope'))
  const result = resultOf(wiredRun.events)
  assert.equal(result.kind, '代码标识符')
  assert.equal(result.degraded, false)
  assert.match(result.projectSense, /工作/)
  const evidence = result.evidence.find(item => item.location === 'src/sandbox/scope.ts:41')
  assert.ok(evidence, `依据里没有 src/sandbox/scope.ts:41：${JSON.stringify(result.evidence)}`)
  assert.match(evidence.excerpt, /export function resolveWorkspaceScope/)
  assert.equal(wiredRun.llm.calls.length, 1)
  assert.equal(wiredRun.llm.calls[0].purpose, 'dsh-projdict.explain')
  // meta 带上本次生效的界面配置，Client 据此决定点击浮窗外是否关闭。
  assert.equal(wiredRun.events.find(event => event.type === 'meta').config.closeOnOutsideClick, true)
})

test('DST-009 检索超时：1500 到 1800 毫秒之间返回，降级为「检索超时」，元文件与会话近轮仍在', async () => {
  const root = copyWorkspace('W1')
  const answer = '项目义：解析工作区\n通用义：一个函数\n依据：1'
  const wiredRun = wired(root, ['看一下 resolveWorkspaceScope'], answer, {
    switches: { retrievalDelayMs: 5000, echoContext: true },
  })
  const { elapsed } = await runOnce(wiredRun.deps, wiredRun.events, request('resolveWorkspaceScope'))
  const result = resultOf(wiredRun.events)
  assert.ok(elapsed >= 1500 && elapsed <= 1800, `实际 ${elapsed} 毫秒`)
  assert.equal(result.degraded, true)
  assert.equal(result.degradedReason, '检索超时')
  const entries = wiredRun.events.find(event => event.type === 'meta').context.entries
  assert.equal(entries.some(entry => entry.kind === '定义上下文'), false)
  assert.equal(entries.some(entry => entry.kind === '项目元文件'), true)
  assert.equal(entries.some(entry => entry.kind === '会话近轮'), true)
})

test('DST-010 检索失败：降级为「检索失败」，项目义与通用义仍有值', async () => {
  const root = copyWorkspace('W1')
  const answer = '项目义：解析工作区\n通用义：一个函数\n依据：1'
  const wiredRun = wired(root, ['看一下 resolveWorkspaceScope'], answer, {
    switches: { retrievalFail: true },
  })
  await runOnce(wiredRun.deps, wiredRun.events, request('resolveWorkspaceScope'))
  const result = resultOf(wiredRun.events)
  assert.equal(result.degradedReason, '检索失败')
  assert.ok(result.projectSense.length > 0)
  assert.ok(result.generalSense.length > 0)
})

test('DST-011 无工作区：四种请求都不读文件，依据只有 1 条最低项目锚点', async () => {
  const root = copyWorkspace('W1')
  const answer = '项目义：解析工作区\n通用义：一个函数\n依据：1'
  const noWorkspaceCases = [
    {
      name: '会话标识查不到',
      build: () => {
        const fake = wired(root, ['看一下 resolveWorkspaceScope'], answer)
        fake.deps.sessions = { get: () => undefined }
        return fake
      },
    },
    {
      name: '会话存在但没有工作目录',
      build: () => {
        const fake = wired(root, ['看一下 resolveWorkspaceScope'], answer)
        fake.deps.sessions = { get: () => ({ header: {}, deriveMessages: () => [] }) }
        fake.deps.workingDirectory = { get: () => '' }
        return fake
      },
    },
    {
      name: 'NO_WORKSPACE 开关',
      build: () => wired(root, ['看一下 resolveWorkspaceScope'], answer, { switches: { noWorkspace: true } }),
    },
  ]
  for (const testCase of noWorkspaceCases) {
    const fake = testCase.build()
    await runOnce(fake.deps, fake.events, request('resolveWorkspaceScope'))
    const result = resultOf(fake.events)
    assert.equal(result.degradedReason, '无工作区', testCase.name)
    assert.equal(fake.fs.calls.readText.length, 0, `${testCase.name}：读了文件`)
    assert.equal(fake.fs.calls.listDir.length, 0, `${testCase.name}：列了目录`)
    assert.equal(result.evidence.length, 1, testCase.name)
    assert.equal(result.evidence[0].type, '最低项目锚点', testCase.name)
    assert.equal(result.evidence.some(item => item.type === '会话片段'), false, testCase.name)
  }

  // 请求体里额外带 cwd 与 glossaryPath：被丢弃，读取目标全部落在会话绑定的工作区里。
  const strong = wired(root, ['看一下 resolveWorkspaceScope'], answer, { switches: { echoContext: true } })
  const body = parseExplainRequest({
    ...request('resolveWorkspaceScope'),
    cwd: 'C:/elsewhere',
    glossaryPath: '../outside.md',
  })
  await runOnce(strong.deps, strong.events, body)
  const probe = createFakeFs()
  const canonicalRoot = probe.processPath(await probe.resolve(root))
  for (const candidate of [...strong.fs.calls.readText, ...strong.fs.calls.listDir]) {
    assert.ok(
      candidate === canonicalRoot || candidate.startsWith(`${canonicalRoot}${path.sep}`),
      `读取落在工作区之外：${candidate}`,
    )
  }
  // 与不带这两个字段时逐字段相同。
  const baseline = wired(root, ['看一下 resolveWorkspaceScope'], answer, { switches: { echoContext: true } })
  await runOnce(baseline.deps, baseline.events, parseExplainRequest(request('resolveWorkspaceScope')))
  assert.deepEqual(resultOf(strong.events), resultOf(baseline.events))
})

test('DST-012 模型失败：只返回失败事件，不写主会话；模型挂起 30 到 31 秒后失败', async () => {
  const root = copyWorkspace('W1')
  const failing = wired(root, ['看一下 resolveWorkspaceScope'], '依据：1', { switches: { modelFail: true } })
  const before = failing.session.deriveMessages().length
  await runOnce(failing.deps, failing.events, request('resolveWorkspaceScope'))
  assert.equal(failing.events.some(event => event.type === 'done'), false)
  // PD-02 R-UX-003：失败文案说清哪一步、为什么、怎么继续。
  assert.deepEqual(failing.events.at(-1), {
    type: 'error',
    message: '模型调用失败：请确认当前 profile 已配置默认模型；可点「重试」再试一次。',
  })
  assert.equal(failing.session.deriveMessages().length, before)
  assert.equal(failing.llm.calls.length, 0)

  const stalled = wired(root, ['看一下 resolveWorkspaceScope'], '依据：1', { switches: { modelStall: true } })
  const { elapsed } = await runOnce(stalled.deps, stalled.events, request('resolveWorkspaceScope'))
  assert.ok(elapsed >= 30000 && elapsed <= 31000, `实际 ${elapsed} 毫秒`)
  assert.deepEqual(stalled.events.at(-1), {
    type: 'error',
    message: '模型 30 秒内没有返回首字：通常是模型服务不可用或网络中断；可点「重试」再试一次。',
  })
})

// ===== PD-02 体验改造（docs/features/PD-02-ux-polish）=====

test('DST-102 模型逐段吐字时：流式出现多条 delta，拼接值与 done 的权威值一致', async () => {
  const root = copyWorkspace('W1')
  const answer = '项目义：解析出工作区\n通用义：一个函数\n依据：1'
  const wiredRun = wired(root, ['看一下 resolveWorkspaceScope'], answer, {
    llmOptions: { chunks: ['项目义：解', '析出工作区\n通用义：一个', '函数\n依据：1'] },
  })
  await runOnce(wiredRun.deps, wiredRun.events, request('resolveWorkspaceScope'))
  const senseDeltas = wiredRun.events.filter(event => event.type === 'sense').map(event => event.delta)
  const generalDeltas = wiredRun.events.filter(event => event.type === 'general').map(event => event.delta)
  // 流式期间逐段下发（至少 2 条），末尾各有一条权威全文（旧客户端与覆盖语义依赖它）。
  assert.ok(senseDeltas.length >= 3, `sense 事件应有流式多条加权威一条：${JSON.stringify(senseDeltas)}`)
  assert.ok(generalDeltas.length >= 2, `general 事件应有流式多条加权威一条：${JSON.stringify(generalDeltas)}`)
  const result = resultOf(wiredRun.events)
  assert.equal(senseDeltas.slice(0, -1).join(''), result.projectSense)
  assert.equal(generalDeltas.slice(0, -1).join(''), result.generalSense)
  assert.equal(senseDeltas.at(-1), result.projectSense)
  assert.equal(generalDeltas.at(-1), result.generalSense)
})

test('DST-102 整段一次吐出（现有假模型路径）：流式一条加权威一条，两层值一致', async () => {
  const root = copyWorkspace('W1')
  const answer = '项目义：解析出工作区根目录\n通用义：解析沙箱作用域的函数\n依据：1'
  const wiredRun = wired(root, ['看一下 resolveWorkspaceScope'], answer)
  await runOnce(wiredRun.deps, wiredRun.events, request('resolveWorkspaceScope'))
  const senseDeltas = wiredRun.events.filter(event => event.type === 'sense').map(event => event.delta)
  const generalDeltas = wiredRun.events.filter(event => event.type === 'general').map(event => event.delta)
  const result = resultOf(wiredRun.events)
  // 整段吐出时切分器正好各放行一条完整层文字，随后是权威全文，两条相同。
  assert.deepEqual(senseDeltas, [result.projectSense, result.projectSense])
  assert.deepEqual(generalDeltas, [result.generalSense, result.generalSense])
})

test('DST-103 meta 事件带上来源类型，加载中即可显示（R-UX-004）', async () => {
  const root = copyWorkspace('W1')
  const answer = '项目义：解析\n通用义：函数\n依据：1'
  const identifier = wired(root, ['看一下 resolveWorkspaceScope'], answer)
  await runOnce(identifier.deps, identifier.events, request('resolveWorkspaceScope'))
  assert.equal(identifier.events.find(event => event.type === 'meta').kind, '代码标识符')

  const glossaryHit = wired(root, ['先过一个 lease 再写入'], answer)
  await runOnce(glossaryHit.deps, glossaryHit.events, request('lease'))
  assert.equal(glossaryHit.events.find(event => event.type === 'meta').kind, '文档术语')
})

test('DST-104 无标记的模型输出：切分器不下发流式文字，只有权威的一条，done 兜底', async () => {
  const root = copyWorkspace('W1')
  const wiredRun = wired(root, ['看一下 resolveWorkspaceScope'], '就是一个函数，用来解析工作目录。')
  await runOnce(wiredRun.deps, wiredRun.events, request('resolveWorkspaceScope'))
  const result = resultOf(wiredRun.events)
  // 切分器对无标记输出全程不下发；事件里只剩权威的一条（R4 兜底：整段当项目义）。
  assert.deepEqual(wiredRun.events.filter(event => event.type === 'sense').map(event => event.delta), [result.projectSense])
  assert.deepEqual(wiredRun.events.filter(event => event.type === 'general').map(event => event.delta), [result.generalSense])
  assert.equal(result.projectSense, '就是一个函数，用来解析工作目录。')
  assert.equal(result.generalSense, '')
})

test('DST-013 模型挂起时请求端断开：模型的中止信号在 1 秒内触发，处理函数在 1 秒内结束', async () => {
  const root = copyWorkspace('W1')
  const hanging = wired(root, ['看一下 resolveWorkspaceScope'], '', { llmOptions: { hang: true } })
  const controller = new AbortController()
  const running = runOnce(hanging.deps, hanging.events, request('resolveWorkspaceScope'), { signal: controller.signal })
  await new Promise(resolve => setTimeout(resolve, 150))
  const abortedAt = Date.now()
  controller.abort()
  await running
  const elapsed = Date.now() - abortedAt
  assert.ok(elapsed < 1000, `处理函数在断开后 ${elapsed} 毫秒才结束`)
  assert.equal(hanging.llm.calls.length, 1)
  assert.equal(hanging.llm.calls[0].signal.aborted, true)
})

test('DST-015 读取范围：越界术语表、指向外部的链接、同前缀兄弟目录都不读', async () => {
  const root = copyWorkspace('W1')
  const parent = path.dirname(root)
  const outsideName = `outside-${path.basename(root)}.md`
  const outside = path.join(parent, outsideName)
  writeFileSync(outside, 'OUTSIDE-MARKER\n', 'utf8')

  // 一：术语表路径越界。
  const escape = wired(root, ['先过一个 lease 再写入'], '项目义：租约\n通用义：凭证\n依据：1', {
    switches: { echoContext: true },
    config: { glossaryPath: `../${outsideName}` },
  })
  await runOnce(escape.deps, escape.events, request('lease'))
  assert.equal(escape.fs.calls.readText.includes(outside), false)
  assert.equal(resultOf(escape.events).degraded, false)
  assert.doesNotMatch(JSON.stringify(escape.events), /OUTSIDE-MARKER/)

  // 二：工作区里一个条目的规范身份落在工作区之外（模拟指向外部的链接，不依赖平台是否允许创建符号链接）。
  const linkedRoot = copyWorkspace('W1', { 'src/leak.ts': 'export const leak = 1\n' })
  const linkedOutside = path.join(parent, `linked-${path.basename(linkedRoot)}.ts`)
  writeFileSync(linkedOutside, 'export const OUTSIDE_MARKER = 2\n', 'utf8')
  const linked = wired(linkedRoot, ['看一下 resolveWorkspaceScope'], '项目义：解析\n通用义：函数\n依据：1', {
    switches: { echoContext: true },
    fsOptions: {
      canonicalOverrides: { [path.join(linkedRoot, 'src', 'leak.ts')]: linkedOutside },
    },
  })
  await runOnce(linked.deps, linked.events, request('resolveWorkspaceScope'))
  assert.equal(linked.fs.calls.readText.includes(linkedOutside), false)
  assert.doesNotMatch(JSON.stringify(linked.events), /OUTSIDE_MARKER/)
  assert.equal(resultOf(linked.events).degraded, false)

  // 三：与工作区同前缀的兄弟目录。
  const siblingName = `${path.basename(root)}-sibling`
  const siblingDir = path.join(parent, siblingName)
  await import('node:fs').then(fs => fs.mkdirSync(siblingDir, { recursive: true }))
  writeFileSync(path.join(siblingDir, 'x.md'), 'SIBLING-MARKER\n', 'utf8')
  const siblingRun = wired(root, ['先过一个 lease 再写入'], '项目义：租约\n通用义：凭证\n依据：1', {
    switches: { echoContext: true },
    config: { glossaryPath: `../${siblingName}/x.md` },
  })
  await runOnce(siblingRun.deps, siblingRun.events, request('lease'))
  assert.equal(siblingRun.fs.calls.readText.some(candidate => candidate.startsWith(siblingDir)), false)
  assert.doesNotMatch(JSON.stringify(siblingRun.events), /SIBLING-MARKER/)
})

test('DST-016 会话近轮：选区所在轮优先，其余从新到旧；W2、W3、W4 的元文件取法', async () => {
  const root = copyWorkspace('W1')
  const answer = '项目义：解析\n通用义：函数\n依据：1'
  const sixMessages = [
    { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '第一条' }] },
    { role: 'user', source: { kind: 'user' }, content: [] },
    { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '第三条' }] },
    { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '看一下 resolveWorkspaceScope' }] },
    { role: 'user', source: { kind: 'user' }, content: [] },
    { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '第六条' }] },
  ]
  const build = (recentTurns, selection, messageText) => {
    const { deps, events } = createDeps({
      sessions: { get: () => ({ header: { cwd: root }, deriveMessages: () => sixMessages }) },
      workingDirectory: { get: () => root },
      fs: createFakeFs(),
      llm: createStubLlm(answer),
      config: { recentTurns },
      switches: { echoContext: true },
    })
    return runOnce(deps, events, request(selection, { messageText })).then(() => events)
  }

  const three = await build(3, 'resolveWorkspaceScope', '')
  assert.deepEqual(sessionEntries(three).map(entry => entry.text), [
    '看一下 resolveWorkspaceScope', '第六条', '第三条',
  ])
  const one = await build(1, 'resolveWorkspaceScope', '')
  assert.deepEqual(sessionEntries(one).map(entry => entry.text), ['看一下 resolveWorkspaceScope'])
  const fromFirst = await build(3, '第一条', '')
  // 选区在第 1 条：选区轮占第 1 个名额，其余从新到旧是第 6、4 条（对应消息 1、6、4）。
  assert.deepEqual(sessionEntries(fromFirst).map(entry => entry.text), ['第一条', '第六条', '看一下 resolveWorkspaceScope'])
  const differing = await build(1, 'ZZZ', '客户端的这条消息')
  assert.deepEqual(sessionEntries(differing).map(entry => entry.text), ['客户端的这条消息'])

  const metaOf = async (fixture, selection) => {
    const wsRoot = copyWorkspace(fixture)
    const { deps, events } = createDeps({
      sessions: { get: () => messagesFromTurns([selection], wsRoot) },
      workingDirectory: { get: () => wsRoot },
      fs: createFakeFs(),
      llm: createStubLlm(answer),
      switches: { echoContext: true },
    })
    await runOnce(deps, events, request(selection))
    const meta = events.find(event => event.type === 'meta')
    return { entries: meta.context.entries, result: resultOf(events) }
  }
  const w2 = await metaOf('W2', '看一下 resolveWorkspaceScope')
  assert.deepEqual(w2.entries.filter(entry => entry.kind === '项目元文件').map(entry => entry.location), ['README', 'pyproject.toml'])
  const w3 = await metaOf('W3', '看一下 resolveWorkspaceScope')
  assert.deepEqual(w3.entries.filter(entry => entry.kind === '项目元文件').map(entry => entry.location), ['README.md'])
  const w4 = await metaOf('W4', '看一下 resolveWorkspaceScope')
  assert.equal(w4.entries.some(entry => entry.kind === '项目元文件'), false)
  assert.equal(w4.result.degraded, false)
})

test('DST-017 定义检索与引用检索：loadConfig 只有引用，doesNotExistAnywhere 都没有', async () => {
  const root = copyWorkspace('W1')
  const build = (selection) => {
    const { deps, events } = createDeps({
      sessions: { get: () => messagesFromTurns([`${selection} 是什么`], root) },
      workingDirectory: { get: () => root },
      fs: createFakeFs(),
      llm: createStubLlm('项目义：一个函数\n通用义：函数\n依据：1'),
      switches: { echoContext: true },
    })
    return runOnce(deps, events, request(selection)).then(() => events)
  }
  const referenced = await build('loadConfig')
  const referencedResult = resultOf(referenced)
  assert.equal(referencedResult.degraded, false)
  assert.ok(referencedResult.evidence.some(item => item.location === 'src/runner.ts:12'))

  const missing = await build('doesNotExistAnywhere')
  const missingEntries = missing.find(event => event.type === 'meta').context.entries
  assert.equal(missingEntries.some(entry => entry.kind === '定义上下文'), false)
  assert.equal(resultOf(missing).degraded, false)
})

test('DST-019 术语表命中优先；G3 解析失败时降级但两层文字仍有值', async () => {
  const withG1 = copyWorkspace('W1', { '.dsh/glossary.md': glossary('G1') })
  const g1 = wired(withG1, ['这里的 token 什么时候过期'], '项目义：认证模块签发的访问凭证\n通用义：文本单元或凭证\n依据：1')
  await runOnce(g1.deps, g1.events, request('token'))
  const g1Result = resultOf(g1.events)
  assert.equal(g1Result.kind, '文档术语')
  assert.equal(g1Result.degraded, false)
  assert.match(g1Result.projectSense, /访问凭证/)
  assert.equal(g1Result.evidence[0].location, '.dsh/glossary.md')
  assert.match(g1.llm.calls[0].messages[0].content[0].text, /访问凭证/)

  const withG3 = copyWorkspace('W1', { '.dsh/glossary.md': glossary('G3') })
  const g3 = wired(withG3, ['先过一个 lease 再写入'], '项目义：写入前取得的租约\n通用义：租约\n依据：1')
  await runOnce(g3.deps, g3.events, request('lease'))
  const g3Result = resultOf(g3.events)
  assert.equal(g3Result.degraded, true)
  assert.equal(g3Result.degradedReason, '术语表解析失败')
  assert.ok(g3Result.projectSense.length > 0)
  assert.ok(g3Result.generalSense.length > 0)
})

test('DST-020 报错日志只带基线上下文，无效词条不参与命中', async () => {
  const withG4 = copyWorkspace('W1', { '.dsh/glossary.md': glossary('G4') })
  const sample = "TypeError: Cannot read properties of undefined (reading 'map')"
  const run = wired(withG4, [sample], '项目义：空值上取了属性\n通用义：运行时类型错误\n依据：1', {
    switches: { echoContext: true },
  })
  await runOnce(run.deps, run.events, request(sample))
  const result = resultOf(run.events)
  assert.equal(result.kind, '报错日志')
  assert.equal(result.degraded, false)
  const entries = run.events.find(event => event.type === 'meta').context.entries
  assert.equal(entries.some(entry => entry.kind === '定义上下文'), false)
  assert.equal(entries.some(entry => entry.kind === '术语表'), false)
})
