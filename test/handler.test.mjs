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
