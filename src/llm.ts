/**
 * 模型调用：路由选择、`purpose` 登记、带首行超时的流式调用。规格 R-QUERY-017、AC-018、plan 的 K13。
 *
 * 模型只取宿主的默认模型，不设第二条来源。`reasoningEffort` 先试 `off`（首屏 3 秒的指标优先）；
 * 某条路由不支持时退回默认模型选择自带的推理档。失败不抛错到界面，统一变成一次解释失败。
 * 30 秒首行超时用中止信号实现（接口没有超时字段）。
 */

import type { GenerateOptions, LlmRequestPurpose, StreamChunk } from '@deepseek-ai/dsh-llm/types'

/** 本插件专用的模型请求用途，设备无关的传输元数据。 */
export const EXPLAIN_PURPOSE = 'dsh-projdict.explain'
export const FOLLOWUP_PURPOSE = 'dsh-projdict.followup'

declare module '@deepseek-ai/dsh-llm/types' {
  interface LlmRequestPurposeMap {
    'dsh-projdict.explain': true
    'dsh-projdict.followup': true
  }
}

/** 首行超时：30 秒。 */
export const MODEL_TIMEOUT_MS = 30_000
/** 关闭推理的取值。 */
export const DEFAULT_REASONING_EFFORT = 'off'

export interface ModelSelectionLike {
  provider: string
  model: string
  reasoningEffort?: string
}

export interface DefaultModelLike {
  currentSelection(): ModelSelectionLike
}

/** `ctx.llm` 里用到的部分；测试用假对象实现同一形状。 */
export interface LlmLike {
  stream(options: GenerateOptions): AsyncIterable<StreamChunk>
}

type ReasoningEffort = NonNullable<GenerateOptions['reasoningEffort']>

export type ModelFailureKind = 'failed' | 'timeout' | 'aborted'

export class ModelFailure extends Error {
  constructor(readonly kind: ModelFailureKind, message = '解释失败') {
    super(message)
    this.name = 'ModelFailure'
  }
}

export interface CompleteExplainOptions {
  llm: LlmLike | undefined
  defaultModel: DefaultModelLike | undefined
  system: string
  prompt: string
  signal: AbortSignal
  switches: { modelFail: boolean; modelStall: boolean; modelStubPath: string | undefined }
  /** 读 MODEL_STUB 指定的固定结果文件；只在测试开关打开时用到。 */
  readStub?: (path: string) => Promise<string>
  timeoutMs?: number
  maxTokens?: number
  /** 请求用途；首答与追问使用不同标识，默认 EXPLAIN_PURPOSE。 */
  purpose?: LlmRequestPurpose
  /**
   * 逐段回调模型的文字增量（PD-02 R-UX-002）。只在真实流式路径回调；
   * modelFail / modelStub 路径不回调，保持「一次解释恰好各一条 sense/general」的旧语义。
   */
  onDelta?: (delta: string) => void
}

function isUnsupportedReasoningEffort(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return message.includes('UNSUPPORTED_REASONING_EFFORT') || message.includes('Unsupported reasoning effort')
}

function waitForAbort(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve()
  return new Promise(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
}

/** 调一次模型，返回完整文本。失败时抛 ModelFailure。 */
export async function completeExplain(options: CompleteExplainOptions): Promise<string> {
  if (options.switches.modelFail) throw new ModelFailure('failed')
  if (options.switches.modelStubPath !== undefined) {
    if (options.readStub === undefined) throw new ModelFailure('failed')
    try {
      return await options.readStub(options.switches.modelStubPath)
    } catch {
      throw new ModelFailure('failed')
    }
  }

  const selection = options.defaultModel?.currentSelection()
  if (selection === undefined || selection.provider === '' || selection.model === '') {
    throw new ModelFailure('failed')
  }

  const timeoutMs = options.timeoutMs ?? MODEL_TIMEOUT_MS
  const controller = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, timeoutMs)
  const onAbort = (): void => controller.abort()
  if (options.signal.aborted) controller.abort()
  else options.signal.addEventListener('abort', onAbort, { once: true })

  try {
    if (options.switches.modelStall) {
      await waitForAbort(controller.signal)
      throw new ModelFailure(options.signal.aborted ? 'aborted' : 'timeout')
    }
    if (options.llm === undefined) throw new ModelFailure('failed')

    const run = async (reasoningEffort: string | undefined): Promise<string> => {
      const chunks = options.llm!.stream({
        provider: selection.provider,
        model: selection.model,
        ...(reasoningEffort === undefined ? {} : { reasoningEffort: reasoningEffort as ReasoningEffort }),
        system: options.system,
        messages: [{ role: 'user', content: [{ type: 'text', text: options.prompt }] }],
        ...(options.maxTokens === undefined ? {} : { maxTokens: options.maxTokens }),
        signal: controller.signal,
        purpose: options.purpose ?? EXPLAIN_PURPOSE,
      })
      let text = ''
      let failure: ModelFailure | undefined
      for await (const chunk of chunks) {
        if (chunk.type === 'text-delta' && typeof chunk.text === 'string') {
          // 先回调再累积：流式期间界面就能看到文字（R-UX-002）。
          options.onDelta?.(chunk.text)
          text += chunk.text
        }
        if (chunk.type === 'finish') {
          const kind = chunk.reason?.kind
          if (kind === 'error') failure = new ModelFailure('failed')
          else if (kind === 'aborted') failure = new ModelFailure(options.signal.aborted ? 'aborted' : 'timeout')
          break
        }
      }
      if (failure !== undefined) throw failure
      if (controller.signal.aborted) {
        throw new ModelFailure(options.signal.aborted ? 'aborted' : 'timeout')
      }
      return text
    }

    try {
      return await run(DEFAULT_REASONING_EFFORT)
    } catch (error) {
      if (error instanceof ModelFailure) throw error
      if (!isUnsupportedReasoningEffort(error)) {
        if (controller.signal.aborted) throw new ModelFailure(options.signal.aborted ? 'aborted' : 'timeout')
        throw new ModelFailure('failed')
      }
      return await run(selection.reasoningEffort)
    }
  } finally {
    clearTimeout(timer)
    options.signal.removeEventListener('abort', onAbort)
  }
}
