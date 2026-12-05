/**
 * 内联追问的 Host 逻辑（PD-03 R-QUERY-026 到 R-QUERY-029、R-COMMON-021）。
 *
 * 追问复用首答的项目上下文装配（`prepareContext`），但不要求三行结构：模型回答按普通文本
 * 逐段下发 `answer`，最后以 `answer-done` 收尾。追问默认不建会话、不写文件；只有用户显式
 * 二次确认的「保存为新会话」才会写会话（由 Client 侧完成，见 client/session-save.ts）。
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  BodyError, MAX_BODY_BYTES, MAX_SESSION_ID_LENGTH, beginSse, checkGate, prepareContext, readJsonBody,
  sendJson, type ExplainDeps, type RequestGate,
} from './explain.ts'
import { FOLLOWUP_PURPOSE, ModelFailure, completeExplain } from './llm.ts'
import type {
  ContextEntry, Evidence, FollowupEvent, FollowupRequest, FollowupTurn, SourceKind,
} from './shared.ts'

export const FOLLOWUP_PATH = '/plugins/dsh-projdict/followup'

/** 追问最多两轮；Host 侧再限一次，避免旧客户端绕过。 */
export const MAX_FOLLOWUPS = 2
/** 单个追问的最大字数。 */
export const MAX_QUESTION_LENGTH = 500
/** 每轮回答回灌给模型的最大字符数。 */
export const MAX_HISTORY_ANSWER_LENGTH = 2000
/** 首答依据最多带 5 条，与首答上限一致。 */
export const MAX_FOLLOWUP_EVIDENCE = 5

const SOURCE_KINDS: ReadonlySet<string> = new Set(['报错日志', '代码标识符', '文档术语', '自然语言'])
const EVIDENCE_TYPES: ReadonlySet<string> = new Set(['文件', '会话片段', '最低项目锚点'])

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function textOf(value: unknown, limit: number): string | null {
  return typeof value === 'string' ? value.slice(0, limit) : null
}

/** 校验首答依据；不合格的条目直接丢弃，不阻断整次追问。 */
function parseEvidence(value: unknown): Evidence[] {
  if (!Array.isArray(value)) return []
  const evidence: Evidence[] = []
  for (const item of value.slice(0, MAX_FOLLOWUP_EVIDENCE)) {
    if (!isRecord(item)) continue
    const type = textOf(item.type, 20)
    const location = textOf(item.location, 500)
    if (type === null || location === null || !EVIDENCE_TYPES.has(type) || location.trim() === '') continue
    const excerpt = textOf(item.excerpt, 300)
    evidence.push({
      type: type as Evidence['type'],
      location: location.trim(),
      ...(excerpt === null || excerpt === '' ? {} : { excerpt }),
    })
  }
  return evidence
}

function parseHistory(value: unknown): FollowupTurn[] {
  if (!Array.isArray(value)) return []
  const turns: FollowupTurn[] = []
  for (const item of value.slice(0, MAX_FOLLOWUPS)) {
    if (!isRecord(item)) continue
    if (typeof item.question !== 'string' || typeof item.answer !== 'string') continue
    const question = item.question.trim().slice(0, MAX_QUESTION_LENGTH)
    if (question === '') continue
    turns.push({ question, answer: item.answer.slice(0, MAX_HISTORY_ANSWER_LENGTH) })
  }
  return turns
}

/** 校验追问请求体；不合格返回 null（与首答接口同口径）。 */
export function parseFollowupRequest(value: unknown): FollowupRequest | null {
  if (!isRecord(value)) return null
  const { sessionId, text, insideCodeBlock, messageText } = value
  if (typeof sessionId !== 'string' || sessionId.trim() === '' || sessionId.length > MAX_SESSION_ID_LENGTH) return null
  if (typeof text !== 'string' || typeof insideCodeBlock !== 'boolean') return null
  const selection = text.trim()
  if (selection.length < 1 || Array.from(selection).length > 2000) return null
  const kind = textOf(value.kind, 20)
  if (kind === null || !SOURCE_KINDS.has(kind)) return null
  const projectSense = textOf(value.projectSense, 120)
  const generalSense = textOf(value.generalSense, 120)
  if (projectSense === null || generalSense === null) return null
  if (typeof value.question !== 'string') return null
  const question = value.question.trim()
  if (question === '' || Array.from(question).length > MAX_QUESTION_LENGTH) return null
  return {
    sessionId,
    text: selection,
    insideCodeBlock,
    messageText: typeof messageText === 'string' ? messageText.slice(0, 2000) : '',
    kind: kind as SourceKind,
    projectSense: projectSense.trim(),
    generalSense: generalSense.trim(),
    evidence: parseEvidence(value.evidence),
    question,
    history: parseHistory(value.history),
  }
}

export interface FollowupPromptInput {
  selection: string
  kind: SourceKind
  projectSense: string
  generalSense: string
  evidence: readonly Evidence[]
  entries: readonly ContextEntry[]
  history: readonly FollowupTurn[]
  question: string
}

/** 拼追问提示词。历史与上下文都有上限，避免一次追问把请求撑大。 */
export function buildFollowupPrompt(input: FollowupPromptInput): { system: string; prompt: string } {
  const system = [
    '你是 DeepSeek Harness 里的「项目词典」追问助手。用户刚看过一个词的项目义与通用义，现在继续追问。',
    '只依据下面给出的项目上下文与首答作答，不要编造文件、行号或片段。',
    '回答用中文，简洁，不超过 300 字；依据不足时直接说明，不要硬猜。',
    '不要重复首答的项目义与通用义，除非用户明确要求。',
  ].join('\n')

  const evidenceBlock = input.evidence.length === 0
    ? '（无）'
    : input.evidence.map(item => `- ${item.type} · ${item.location}`).join('\n')
  const contextBlock = input.entries.length === 0
    ? '（无）'
    : input.entries.map(entry => `[${entry.id}]（${entry.kind} · ${entry.location}）\n${entry.text}`).join('\n')
  const historyBlock = input.history.length === 0
    ? '（无）'
    : input.history.map((turn, index) => `第 ${index + 1} 轮问：${turn.question}\n第 ${index + 1} 轮答：${turn.answer}`).join('\n')

  const prompt = [
    '【选中内容】',
    input.selection,
    '【来源类型】',
    input.kind,
    '【首答·项目义】',
    input.projectSense,
    '【首答·通用义】',
    input.generalSense,
    '【首答依据】',
    evidenceBlock,
    '【项目上下文】',
    contextBlock,
    '【此前的追问】',
    historyBlock,
    '【本次追问】',
    input.question,
  ].join('\n')

  return { system, prompt }
}

/** 追问失败文案：按「哪一步、为什么、怎么继续」写；aborted 不下发。 */
export function followupErrorMessage(error: unknown): string | undefined {
  if (error instanceof ModelFailure) {
    if (error.kind === 'aborted') return undefined
    if (error.kind === 'timeout') return '追问 30 秒内没有返回首字：通常是模型服务不可用或网络中断；可点「重试」再试一次。'
    return '追问调用失败：请确认当前 profile 已配置默认模型；可点「重试」再试一次。'
  }
  return '追问通道出错：请求未完成；可点「重试」再试一次，仍失败请重启 DSH。'
}

export interface FollowupInput {
  request: FollowupRequest
  signal: AbortSignal
  emit: (event: FollowupEvent) => void
}

/** 一次追问：项目上下文 → 模型 → 普通文本流式事件。不建会话、不写文件。 */
export async function runFollowup(input: FollowupInput, deps: ExplainDeps): Promise<void> {
  const { request, signal, emit } = input
  if (signal.aborted) return

  const context = await prepareContext({ request, signal }, deps)
  const { system, prompt } = buildFollowupPrompt({
    selection: request.text,
    kind: request.kind,
    projectSense: request.projectSense,
    generalSense: request.generalSense,
    evidence: request.evidence,
    entries: context.entries,
    history: request.history,
    question: request.question,
  })

  let answer: string
  try {
    answer = await completeExplain({
      llm: deps.llm,
      defaultModel: deps.defaultModel,
      system,
      prompt,
      signal,
      switches: deps.switches,
      ...(deps.readStub === undefined ? {} : { readStub: deps.readStub }),
      ...(deps.modelTimeoutMs === undefined ? {} : { timeoutMs: deps.modelTimeoutMs }),
      maxTokens: 400,
      purpose: FOLLOWUP_PURPOSE,
      onDelta: (delta) => {
        if (!signal.aborted) emit({ type: 'answer', delta })
      },
    })
  } catch (error) {
    if (!signal.aborted) {
      const message = followupErrorMessage(error)
      if (message !== undefined) emit({ type: 'error', message })
    }
    return
  }
  if (signal.aborted) return
  if (answer.trim() === '') {
    emit({ type: 'error', message: '模型没有返回内容：请点「重试」再试一次。' })
    return
  }
  emit({ type: 'answer-done', answer })
}

export interface FollowupServices {
  gate: RequestGate | undefined
  followup: (input: FollowupInput) => Promise<void>
}

/** 追问接口：与首答接口同款两道门、请求体上限与 SSE 收尾。 */
export function createFollowupHandler(services: () => FollowupServices) {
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
      body = await readJsonBody(req, MAX_BODY_BYTES)
    } catch (error) {
      sendJson(res, error instanceof BodyError ? error.status : 400, { error: 'invalid request body' })
      return
    }
    const request = parseFollowupRequest(body)
    if (request === null) {
      sendJson(res, 400, { error: 'invalid request' })
      return
    }

    const controller = new AbortController()
    res.on('close', () => {
      if (!res.writableEnded) controller.abort()
    })
    const emit = beginSse<FollowupEvent>(res)
    try {
      await current.followup({ request, signal: controller.signal, emit })
    } catch {
      emit({ type: 'error', message: '追问通道出错：请求未完成；可点「重试」再试一次，仍失败请重启 DSH。' })
    } finally {
      if (!res.writableEnded) res.end()
    }
  }
}
