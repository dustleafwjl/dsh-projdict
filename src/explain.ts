/**
 * 解释接口：请求的两道门、参数校验、SSE 事件与一次解释的编排。
 *
 * 路由是 `/plugins/dsh-projdict/explain`。请求体里不含任何文件路径，工作区根由 Host 从会话标识自己取。
 * 两道门任一不过即拒绝，期间不读取任何文件、不调用模型（规格 R-COMMON-012、AC-023）：
 * - 第一道，宿主的连接围栏 `ctx.connection.requestRejection`：Host 头的回环校验、拒绝跨站、有 Origin 时要求同权限、
 *   校验浏览器的连接凭证。裸注册的路由不继承这道围栏，要自己调用。
 * - 第二道，本插件加严：Host 头的主机是回环地址且端口等于套接字的实际监听端口；Origin 存在时同此要求；
 *   Origin 为 `null` 拒绝；Sec-Fetch-Site 存在时必须是 same-origin。
 * 桌面版的请求经主进程转发、不带 Origin，靠第一道门的连接凭证放行。
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import type { ExplainEvent, ExplainRequest } from './shared.ts'

export const ROUTE_PATH = '/plugins/dsh-projdict/explain'
/** 请求体的上限。选区与所在消息文字各不超过 2000 字符，留足余量。 */
export const MAX_BODY_BYTES = 64 * 1024
export const MAX_SESSION_ID_LENGTH = 200

const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(['127.0.0.1', 'localhost', '::1'])

/** 宿主连接围栏的最小形状。`ctx.connection` 满足它。 */
export interface RequestGate {
  requestRejection(request: {
    readonly headers: Headers | Readonly<Record<string, string | readonly string[] | undefined>>
  }): 401 | 403 | undefined
}

export type HttpHeaders = Readonly<Record<string, string | readonly string[] | undefined>>

export type GateVerdict =
  | { ok: true }
  | { ok: false; status: 400 | 403 | 405 | 413; reason: string }

function header(headers: HttpHeaders, name: string): string | undefined {
  const value = headers[name]
  if (value === undefined) return undefined
  return Array.isArray(value) ? value.join(',') : String(value)
}

/** 解析 `host[:port]`；IPv6 写在方括号里。 */
function parseAuthority(value: string): { hostname: string; port: number | undefined } | null {
  const text = value.trim().toLowerCase()
  if (text === '') return null
  try {
    const parsed = new URL(`http://${text}`)
    if (parsed.hostname === '') return null
    return {
      hostname: parsed.hostname.startsWith('[') ? parsed.hostname.slice(1, -1) : parsed.hostname,
      port: parsed.port === '' ? undefined : Number(parsed.port),
    }
  } catch {
    return null
  }
}

/** Origin 的端口：省略时取协议的默认端口。 */
function originPort(parsed: URL): number {
  return parsed.port === '' ? (parsed.protocol === 'https:' ? 443 : 80) : Number(parsed.port)
}

/** 两道门。纯函数，测试直接喂请求头与监听端口。 */
export function checkGate(input: {
  method: string
  headers: HttpHeaders
  /** 这条连接的实际监听端口，取自套接字。 */
  localPort: number | undefined
  /** 宿主连接围栏；拿不到时按拒绝处理。 */
  gate: RequestGate | undefined
}): GateVerdict {
  if (input.method !== 'POST') return { ok: false, status: 405, reason: 'method not allowed' }
  const { headers, localPort, gate } = input
  if (gate === undefined || localPort === undefined) return { ok: false, status: 403, reason: 'forbidden' }
  // 规格要求拒绝时一律 403，不区分「没带凭证」与「来源不受信任」。
  if (gate.requestRejection({ headers }) !== undefined) return { ok: false, status: 403, reason: 'forbidden' }

  const hostHeader = header(headers, 'host')
  const host = hostHeader === undefined ? null : parseAuthority(hostHeader)
  if (host === null || !LOOPBACK_HOSTS.has(host.hostname) || host.port !== localPort) {
    return { ok: false, status: 403, reason: 'forbidden' }
  }

  const originHeader = header(headers, 'origin')
  if (originHeader !== undefined) {
    if (originHeader === 'null') return { ok: false, status: 403, reason: 'forbidden' }
    let origin: URL
    try {
      origin = new URL(originHeader)
    } catch {
      return { ok: false, status: 403, reason: 'forbidden' }
    }
    if (origin.protocol !== 'http:' && origin.protocol !== 'https:') return { ok: false, status: 403, reason: 'forbidden' }
    if (!LOOPBACK_HOSTS.has(origin.hostname) || originPort(origin) !== localPort) {
      return { ok: false, status: 403, reason: 'forbidden' }
    }
  }

  const fetchSite = header(headers, 'sec-fetch-site')
  if (fetchSite !== undefined && fetchSite !== 'same-origin') return { ok: false, status: 403, reason: 'forbidden' }
  return { ok: true }
}

export const SELECTION_LIMIT = 2000

export class BodyError extends Error {
  constructor(readonly status: 400 | 413, message: string) {
    super(message)
  }
}

/** 读 JSON 请求体，超过上限即拒绝。 */
export function readJsonBody(req: IncomingMessage, maxBytes = MAX_BODY_BYTES): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let received = 0
    let settled = false
    // 定案后继续读完请求体，但不收进缓冲；error 监听留着，去掉的话对端重置会变成未捕获异常。
    const fail = (status: 400 | 413, message: string): void => {
      if (settled) return
      settled = true
      reject(new BodyError(status, message))
    }
    req.on('data', (chunk: Buffer) => {
      received += chunk.length
      if (settled) return
      if (received > maxBytes) {
        fail(413, 'request body too large')
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (settled) return
      settled = true
      const raw = Buffer.concat(chunks).toString('utf8')
      if (raw.trim() === '') {
        resolve({})
        return
      }
      try {
        resolve(JSON.parse(raw))
      } catch {
        reject(new BodyError(400, 'invalid JSON'))
      }
    })
    req.on('error', () => fail(400, 'request body aborted'))
    req.on('aborted', () => fail(400, 'request body aborted'))
  })
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * 校验请求体并只保留四个字段。其余字段一律忽略——请求体里出现路径也不会被用到（规格 R-COMMON-011）。
 * 不合格时返回 null。
 */
export function parseExplainRequest(value: unknown): ExplainRequest | null {
  if (!isRecord(value)) return null
  const { sessionId, text, insideCodeBlock, messageText } = value
  if (typeof sessionId !== 'string' || sessionId.trim() === '' || sessionId.length > MAX_SESSION_ID_LENGTH) return null
  if (typeof text !== 'string') return null
  const trimmed = text.trim()
  const length = Array.from(trimmed).length
  if (length < 1 || length > SELECTION_LIMIT) return null
  if (typeof insideCodeBlock !== 'boolean') return null
  const message = typeof messageText === 'string' ? messageText.slice(0, SELECTION_LIMIT) : ''
  return { sessionId, text: trimmed, insideCodeBlock, messageText: message }
}

export interface ExplainInput {
  request: ExplainRequest
  /** 请求端断开时触发。模型调用与检索都要听它。 */
  signal: AbortSignal
  emit: (event: ExplainEvent) => void
}

export interface ExplainServices {
  gate: RequestGate | undefined
  /** 一次解释的编排。来源识别、模型调用与依据核对在后续步骤接入。 */
  explain: (input: ExplainInput) => Promise<void>
}

export function sendJson(res: ServerResponse, status: number, body: unknown): void {
  if (res.writableEnded) return
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify(body))
}

/** 开始 SSE 响应，返回发事件的函数。 */
export function beginSse(res: ServerResponse): (event: ExplainEvent) => void {
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-store',
    connection: 'keep-alive',
  })
  return (event) => {
    if (res.writableEnded || res.destroyed) return
    res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
  }
}

/** 造解释接口的处理函数。服务在每次请求时取，便于测试替换。 */
export function createExplainHandler(services: () => ExplainServices) {
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const current = services()
    const verdict = checkGate({
      method: req.method ?? '',
      headers: req.headers,
      localPort: req.socket.localPort,
      gate: current.gate,
    })
    if (!verdict.ok) {
      sendJson(res, verdict.status, { error: verdict.reason })
      return
    }
    let body: unknown
    try {
      body = await readJsonBody(req)
    } catch (error) {
      const status = error instanceof BodyError ? error.status : 400
      sendJson(res, status, { error: 'invalid request body' })
      return
    }
    const request = parseExplainRequest(body)
    if (request === null) {
      sendJson(res, 400, { error: 'invalid request' })
      return
    }

    // 请求端断开：响应还没写完就关闭了，说明是对端中止。
    const controller = new AbortController()
    res.on('close', () => {
      if (!res.writableEnded) controller.abort()
    })
    const emit = beginSse(res)
    try {
      await current.explain({ request, signal: controller.signal, emit })
    } catch {
      emit({ type: 'error', message: '解释失败' })
    } finally {
      if (!res.writableEnded) res.end()
    }
  }
}
