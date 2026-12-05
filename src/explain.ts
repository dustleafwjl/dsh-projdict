/**
 * 解释接口：请求的两道门、参数校验、SSE 事件，以及一次解释的编排。
 *
 * 路由是 `/plugins/dsh-projdict/explain`。请求体里不含任何文件路径，工作区根由 Host 从会话标识自己取。
 * 两道门任一不过即拒绝，期间不读取任何文件、不调用模型（规格 R-COMMON-012、AC-023）：
 * - 第一道，宿主的连接围栏 `ctx.connection.requestRejection`：Host 头的回环校验、拒绝跨站、有 Origin 时要求同权限、
 *   校验浏览器的连接凭证。裸注册的路由不继承这道围栏，要自己调用。
 * - 第二道，本插件加严：Host 头的主机是回环地址且端口等于套接字的实际监听端口；Origin 存在时同此要求；
 *   Origin 为 `null` 拒绝；Sec-Fetch-Site 存在时必须是 same-origin。
 * 桌面版的请求经主进程转发、不带 Origin，靠第一道门的连接凭证放行。
 *
 * PD-02 体验改造（docs/features/PD-02-ux-polish/spec.md）：meta 事件提前带上来源类型（R-UX-004）；
 * 模型流式输出经 stream.ts 切分后逐段下发（R-UX-002），done 仍是唯一权威结果；
 * 失败事件按「哪一步、为什么、怎么继续」给出具体文案（R-UX-003）。
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import { classify } from './classify.ts'
import type { TestSwitches } from './config.ts'
import {
  assembleContext, lowestAnchor, openWorkspace, readGlossary, readMetaFiles, runRetrieval,
  type FsLike, type WorkspaceReader,
} from './context.ts'
import { glossaryIndex, parseGlossary } from './glossary.ts'
import { completeExplain, ModelFailure, type DefaultModelLike, type LlmLike } from './llm.ts'
import { createSenseSplitter } from './stream.ts'
import {
  resolveWorkspace, selectRecentTurns, sessionTurns,
  type SessionsLike, type WorkingDirectoryLike, type Workspace,
} from './session.ts'
import type {
  ContextEntry, DegradedReason, Evidence, ExplainEvent, ExplainRequest, ExplainResult, SourceKind,
} from './shared.ts'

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

export interface ExplainDeps {
  sessions: SessionsLike
  workingDirectory: WorkingDirectoryLike
  /** 文件服务；不可用时按「检索失败」处理。 */
  fs: FsLike | undefined
  llm: LlmLike | undefined
  defaultModel: DefaultModelLike | undefined
  config: {
    recentTurns: number
    contextTokenBudget: number
    retrievalTimeoutMs: number
    glossaryPath: string
    closeOnOutsideClick: boolean
  }
  switches: TestSwitches
  /** 读 MODEL_STUB 文件；只在测试开关打开时用到。 */
  readStub?: (path: string) => Promise<string>
  /** 首行超时，默认 30 秒。测试可改短。 */
  modelTimeoutMs?: number
}

/** 项目义与通用义各不超过 120 字。 */
export const SENSE_LIMIT = 120
/** 依据列表上限。 */
export const EVIDENCE_LIMIT = 5
/** 依据片段上限。 */
export const EVIDENCE_EXCERPT_LIMIT = 300

export interface ParsedAnswer {
  projectSense: string
  generalSense: string
  evidenceIds: number[]
}

function cleanLine(line: string): string {
  return line.replace(/^\s*[-*+]\s+/, '').replace(/\*\*/g, '').trim()
}

function valueAfter(line: string, prefix: string): string | null {
  const cleaned = cleanLine(line)
  if (!cleaned.startsWith(prefix)) return null
  return cleaned.slice(prefix.length).trim()
}

function limitText(text: string, limit: number): string {
  return Array.from(text).slice(0, limit).join('')
}

/**
 * 解析模型的三行输出。容忍加粗标记、列表符号与多余空行。
 * 解析不出项目义行时整段当项目义，依据为空（plan 的 R4 兜底）。
 */
export function parseAnswer(text: string): ParsedAnswer {
  let projectSense: string | null = null
  let generalSense = ''
  let evidenceIds: number[] = []
  for (const line of text.split(/\r?\n/)) {
    const project = valueAfter(line, '项目义：') ?? valueAfter(line, '项目义:')
    if (project !== null) {
      if (projectSense === null) projectSense = project
      continue
    }
    const general = valueAfter(line, '通用义：') ?? valueAfter(line, '通用义:')
    if (general !== null) {
      generalSense = general
      continue
    }
    const evidence = valueAfter(line, '依据：') ?? valueAfter(line, '依据:')
    if (evidence !== null) {
      evidenceIds = [...evidence.matchAll(/\d+/g)].map(match => Number(match[0]))
    }
  }
  if (projectSense === null) {
    return { projectSense: limitText(cleanLine(text), SENSE_LIMIT), generalSense: '', evidenceIds: [] }
  }
  return {
    projectSense: limitText(projectSense, SENSE_LIMIT),
    generalSense: limitText(generalSense, SENSE_LIMIT),
    evidenceIds: [...new Set(evidenceIds)],
  }
}

/** 把模型引用的条目编号核对成依据；对不上的编号丢弃。 */
export function verifyEvidence(ids: readonly number[], entries: readonly ContextEntry[]): Evidence[] {
  const byId = new Map(entries.map(entry => [entry.id, entry]))
  const evidence: Evidence[] = []
  for (const id of ids) {
    const entry = byId.get(id)
    if (entry === undefined) continue
    evidence.push({
      type: entry.kind === '会话近轮' ? '会话片段' : '文件',
      location: entry.location,
      excerpt: limitText(entry.text, EVIDENCE_EXCERPT_LIMIT),
    })
    if (evidence.length >= EVIDENCE_LIMIT) break
  }
  return evidence
}

/** 拼系统提示与用户提示。条目编号就是依据行要引用的编号。 */
export function buildPrompt(input: {
  selection: string
  kind: SourceKind
  insideCodeBlock: boolean
  workspace: Workspace | null
  entries: readonly ContextEntry[]
  recentTurns: readonly string[]
}): { system: string; prompt: string } {
  const system = [
    '你是 DeepSeek Harness 里的「项目词典」。用户在对话里选中了一段文字，你要先说明它在这个项目里指什么，再给通用义，最后给依据。',
    '只依据下面给出的项目上下文件作答，不要编造文件、行号或片段。',
    '严格输出三行，不要代码块、不要空行、不要多余说明：',
    '项目义：<一句话，不超过 120 字，中文；标识符、路径与专有名词保留原文>',
    '通用义：<一句话，不超过 120 字，中文>',
    '依据：<项目上下文条目的编号，用英文逗号分隔，至少一个；无条目时留空>',
  ].join('\n')

  const contextLines = input.entries.map(entry => `[${entry.id}]（${entry.kind} · ${entry.location}）\n${entry.text}`)
  const baseline = input.workspace === null
    ? '当前会话没有绑定工作区：不要引用任何文件或会话条目，依据留空。'
    : `当前工作区：${input.workspace.name}（${input.workspace.path}）。`
  const prompt = [
    '【选中内容】',
    input.selection,
    '【来源类型】',
    input.kind,
    `【是否在代码块内】${input.insideCodeBlock ? '是' : '否'}`,
    '【项目上下文】',
    contextLines.length === 0 ? '（无）' : contextLines.join('\n'),
    '【说明】',
    baseline,
    input.recentTurns.length === 0 ? '' : '上面的「会话近轮」条目只用于理解用户语境，不要当作文档引用。',
  ].filter(line => line !== '').join('\n')

  return { system, prompt }
}

function emitMeta(
  emit: (event: ExplainEvent) => void,
  workspace: Workspace | null,
  degradedReason: DegradedReason | undefined,
  kind: SourceKind,
  entries: readonly ContextEntry[],
  estimatedTokens: number,
  echoContext: boolean,
  config: { closeOnOutsideClick: boolean },
): void {
  emit({
    type: 'meta',
    degraded: degradedReason !== undefined,
    ...(degradedReason === undefined ? {} : { degradedReason }),
    workspace: workspace === null ? null : { name: workspace.name, path: workspace.path },
    // 来源类型在模型调用前就已识别完，提前带给浮窗，加载中即可显示（R-UX-004）。
    kind,
    config: { closeOnOutsideClick: config.closeOnOutsideClick },
    ...(echoContext ? { context: { entries: [...entries], estimatedTokens } } : {}),
  })
}

/** 失败态的具体说明（R-UX-003）：按「哪一步、为什么、怎么继续」写。aborted 不下发（请求已被客户端关闭）。 */
export function modelErrorMessage(error: unknown): string | undefined {
  if (error instanceof ModelFailure) {
    if (error.kind === 'aborted') return undefined
    if (error.kind === 'timeout') return '模型 30 秒内没有返回首字：通常是模型服务不可用或网络中断；可点「重试」再试一次。'
    return '模型调用失败：请确认当前 profile 已配置默认模型；可点「重试」再试一次。'
  }
  return '解释通道出错：请求未完成；可点「重试」再试一次，仍失败请重启 DSH。'
}

async function modelAnswer(
  deps: ExplainDeps,
  input: ExplainInput,
  system: string,
  prompt: string,
  onDelta: ((delta: string) => void) | undefined,
): Promise<string> {
  return completeExplain({
    llm: deps.llm,
    defaultModel: deps.defaultModel,
    system,
    prompt,
    signal: input.signal,
    switches: deps.switches,
    readStub: deps.readStub,
    ...(deps.modelTimeoutMs === undefined ? {} : { timeoutMs: deps.modelTimeoutMs }),
    ...(onDelta === undefined ? {} : { onDelta }),
  })
}

/** 首答与追问共用的项目上下文。 */
export interface PreparedContext {
  workspace: Workspace | null
  reader: WorkspaceReader | null
  degradedReason: DegradedReason | undefined
  entries: ContextEntry[]
  estimatedTokens: number
  recentTurns: string[]
  kind: SourceKind
}

/**
 * 解析工作区、读术语表与项目元文件、做检索并组装上下文（PD-03：追问复用）。
 * 不发送任何事件；首答与追问各自决定怎么用这份上下文。
 */
export async function prepareContext(
  input: { request: ExplainRequest; signal: AbortSignal },
  deps: ExplainDeps,
): Promise<PreparedContext> {
  const { request, signal } = input
  let workspace: Workspace | null = null
  if (!deps.switches.noWorkspace) {
    const resolution = resolveWorkspace(deps.sessions, deps.workingDirectory, request.sessionId)
    if (resolution.kind === 'ok') workspace = resolution.workspace
  }

  let reader: WorkspaceReader | null = null
  let degradedReason: DegradedReason | undefined
  let entries: ContextEntry[] = []
  let estimatedTokens = 0
  let recentTurns: string[] = []
  // 没有工作区时只能用纯文本启发式分类；读了工作区之后按术语表命中重算一次。
  let kind: SourceKind = classify({
    text: request.text,
    insideCodeBlock: request.insideCodeBlock,
  })

  if (workspace !== null && deps.fs !== undefined) {
    try {
      reader = await openWorkspace(deps.fs, workspace.path, signal)
    } catch {
      reader = null
      degradedReason = '检索失败'
    }
  } else if (workspace !== null) {
    degradedReason = '检索失败'
  } else {
    degradedReason = '无工作区'
  }

  if (reader !== null) {
    const glossary = await readGlossary(reader, deps.config.glossaryPath, parseGlossary)
    if (glossary.failed && degradedReason === undefined) degradedReason = '术语表解析失败'
    const glossaryTerms = glossaryIndex(glossary.entries)
    kind = classify({
      text: request.text,
      insideCodeBlock: request.insideCodeBlock,
      glossaryTerms: new Set(glossaryTerms.keys()),
    })

    const session = deps.sessions.get(request.sessionId)
    const turns = session === undefined ? [] : sessionTurns(session.deriveMessages())
    recentTurns = selectRecentTurns(turns, request.text, request.messageText, deps.config.recentTurns)

    const meta = await readMetaFiles(reader)
    const retrieval = await runRetrieval(reader, {
      kind,
      selection: request.text,
      retrievalTimeoutMs: deps.config.retrievalTimeoutMs,
      switches: deps.switches,
      signal,
    })
    if (retrieval.degradedReason !== undefined && degradedReason === undefined) {
      degradedReason = retrieval.degradedReason
    }

    const hit = glossary.location === '' ? undefined : glossaryTerms.get(request.text)
    const assembled = assembleContext({
      glossaryHit: hit === undefined ? null : { location: glossary.location, entry: hit },
      retrieval: retrieval.excerpts,
      meta,
      recentTurns,
      budget: deps.config.contextTokenBudget,
    })
    entries = assembled.entries
    estimatedTokens = assembled.estimatedTokens
  }

  return { workspace, reader, degradedReason, entries, estimatedTokens, recentTurns, kind }
}

/** 一次解释的编排：来源识别 → 项目上下文 → 模型 → 三行解析 → 依据核对 → SSE 事件。 */
export async function runExplain(input: ExplainInput, deps: ExplainDeps): Promise<void> {
  const { request, signal, emit } = input
  if (signal.aborted) return

  const context = await prepareContext(input, deps)
  const { workspace, reader, entries, estimatedTokens, recentTurns, kind } = context
  let { degradedReason } = context

  emitMeta(emit, workspace, degradedReason, kind, entries, estimatedTokens, deps.switches.echoContext, deps.config)

  const { system, prompt } = buildPrompt({
    selection: request.text,
    kind,
    insideCodeBlock: request.insideCodeBlock,
    workspace,
    entries,
    recentTurns,
  })

  // 模型流式吐字时按三行标记切开，逐段下发给浮窗（R-UX-002）；
  // done 仍是唯一权威结果，流式期间的文字允许被它覆盖。
  const splitter = createSenseSplitter()
  const onDelta = (delta: string): void => {
    const split = splitter.feed(delta)
    if (split.senseDelta !== '') emit({ type: 'sense', delta: split.senseDelta })
    if (split.generalDelta !== '') emit({ type: 'general', delta: split.generalDelta })
  }

  let answer: string
  try {
    answer = await modelAnswer(deps, input, system, prompt, onDelta)
  } catch (error) {
    if (!(error instanceof ModelFailure) && !(error instanceof Error)) throw error
    if (!signal.aborted) {
      const message = modelErrorMessage(error)
      if (message !== undefined) emit({ type: 'error', message })
    }
    return
  }
  if (signal.aborted) return

  const parsed = parseAnswer(answer)
  let verified = verifyEvidence(parsed.evidenceIds, entries)
  let degraded = degradedReason !== undefined
  const anchor = lowestAnchor(workspace)

  if (workspace === null || reader === null) {
    // 无工作区或工作区打不开：不采纳模型给出的依据，也不给模型可引用的条目编号。
    verified = [anchor]
    degraded = true
    degradedReason = workspace === null ? '无工作区' : '检索失败'
  } else if (degraded) {
    verified = [anchor, ...verified].slice(0, EVIDENCE_LIMIT)
  } else if (verified.length === 0) {
    degraded = true
    degradedReason = '依据不可核对'
    verified = [anchor]
  }

  const result: ExplainResult = {
    text: request.text,
    kind,
    projectSense: parsed.projectSense,
    generalSense: parsed.generalSense,
    evidence: verified,
    degraded,
    ...(degradedReason === undefined ? {} : { degradedReason }),
  }
  // 流式期间已逐段下发过文字；这里再发权威全文（旧客户端与覆盖语义都依赖它），done 收尾。
  emit({ type: 'sense', delta: result.projectSense })
  emit({ type: 'general', delta: result.generalSense })
  emit({ type: 'done', result })
}

export interface ExplainServices {
  gate: RequestGate | undefined
  /** 一次解释的编排。 */
  explain: (input: ExplainInput) => Promise<void>
}

export function sendJson(res: ServerResponse, status: number, body: unknown): void {
  if (res.writableEnded) return
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify(body))
}

/** 开始 SSE 响应，返回发事件的函数；事件类型由调用方决定（首答/追问共用）。 */
export function beginSse<T extends { type: string }>(res: ServerResponse): (event: T) => void {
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
    const emit = beginSse<ExplainEvent>(res)
    try {
      await current.explain({ request, signal: controller.signal, emit })
    } catch {
      emit({ type: 'error', message: '解释通道出错：请求未完成；可点「重试」再试一次，仍失败请重启 DSH。' })
    } finally {
      if (!res.writableEnded) res.end()
    }
  }
}
