/**
 * 「保存为新会话」的 Client 侧实现（PD-03 R-CREATE-001 到 R-CREATE-003）。
 *
 * 只使用宿主已有的 `ctx.sessions` 与可选的 `ctx.workspaces`：create 新会话 → retain 绑定 →
 * await ready → session.prompt 发送整理文本 → release。没有会话服务时由调用方隐藏按钮。
 * 这里不写浏览器存储，也不读写工作区文件；唯一副作用是用户二次确认后的新会话历史。
 */

/** 保存文本里的一轮追问。 */
export interface SessionTextTurn {
  question: string
  answer: string
  phase: 'loading' | 'ready' | 'failed'
}

export interface SessionTextInput {
  text: string
  projectSense: string
  generalSense: string
  evidence: readonly { type: string; location: string }[]
  turns: readonly SessionTextTurn[]
}

export interface SaveSessionResult {
  sessionId: string
  title: string
}

/** 保存文本上限：一次会话消息不需要把整段对话无限带过去。 */
export const MAX_SESSION_TEXT_LENGTH = 6000
/** 一次保存最多等多久；宿主 RPC 挂住时必须给用户可继续的错误。 */
export const SAVE_TIMEOUT_MS = 30_000
/** 发送给模型的内容必须是文本块。 */
export interface SessionPromptPart {
  type: 'text'
  text: string
}

interface RemoteResultLike<T> {
  ok: boolean
  value?: T
  error?: { message?: string }
}

interface SessionFaceLike {
  prompt(
    content: SessionPromptPart[],
    mode: 'queue',
    signal?: AbortSignal,
  ): Promise<RemoteResultLike<{ accepted: true }>>
  rename(title: string): Promise<RemoteResultLike<{ title: string }>>
}

interface SessionReferenceLike {
  ready: Promise<unknown>
  binding?: { session?: SessionFaceLike }
  release(): void
}

interface SessionSummaryLike {
  cwd?: string
}

interface SessionsLike {
  create(options?: { cwd?: string; workspaceId?: string }): Promise<string>
  retain(
    id: string,
    options: { source: 'controllerOperation'; signal?: AbortSignal },
  ): SessionReferenceLike
  list?: { getSnapshot?: () => { byId?: Record<string, SessionSummaryLike> } }
}

interface WorkspacesLike {
  list?: { getSnapshot?: () => { items?: Array<{ workspaceId?: string; path?: string }> } }
}

/** 当前环境是否有可用的会话服务；没有时保存按钮不出现（R-CREATE-004）。 */
export function hasSessionService(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) return false
  const candidate = value as { create?: unknown; retain?: unknown }
  return typeof candidate.create === 'function' && typeof candidate.retain === 'function'
}

function messageOf(error: unknown): string {
  if (error instanceof Error && error.message !== '') return error.message
  if (typeof error === 'object' && error !== null && 'message' in error) {
    const message = (error as { message?: unknown }).message
    if (typeof message === 'string' && message !== '') return message
  }
  return String(error)
}

/** 从宿主会话列表里取当前会话的工作目录；取不到时返回 undefined。 */
function cwdOf(sessions: SessionsLike, sessionId: string): string | undefined {
  try {
    const cwd = sessions.list?.getSnapshot?.()?.byId?.[sessionId]?.cwd
    return typeof cwd === 'string' && cwd.trim() !== '' ? cwd : undefined
  } catch {
    return undefined
  }
}

/** 按路径找已登记的工作区；找不到时让宿主按 cwd 或默认位置创建。 */
function workspaceIdFor(workspaces: unknown, cwd: string | undefined): string | undefined {
  if (cwd === undefined || typeof workspaces !== 'object' || workspaces === null) return undefined
  try {
    const items = (workspaces as WorkspacesLike).list?.getSnapshot?.()?.items ?? []
    const match = items.find(item => item.path === cwd && typeof item.workspaceId === 'string')
    return match?.workspaceId
  } catch {
    return undefined
  }
}

/** 默认会话标题：以选中内容为主，避免出现一个只有时间戳的会话。 */
export function sessionTitleOf(selection: string): string {
  const compact = Array.from(selection.replace(/\s+/g, ' ').trim()).slice(0, 40).join('')
  return compact === '' ? '项目词典对话' : `项目词典 · ${compact}`
}

/**
 * 整理要写入新会话的文本。只放当前浮窗里用户可见的信息：选中内容、项目义、通用义、
 * 依据定位与已完成的追问；不加入上下文原文、文件内容或浏览器数据。
 */
export function buildSessionText(input: SessionTextInput): string {
  const lines: string[] = [
    '以下内容来自「项目词典」浮窗，请在此基础上继续讨论。',
    '',
    `选中内容：${input.text}`,
    '',
    `项目义：${input.projectSense}`,
    `通用义：${input.generalSense}`,
  ]
  if (input.evidence.length > 0) {
    lines.push('', '依据：')
    for (const item of input.evidence) lines.push(`- ${item.type} · ${item.location}`)
  }
  for (const turn of input.turns) {
    if (turn.phase !== 'ready' || turn.answer.trim() === '') continue
    lines.push('', `追问：${turn.question}`, `回答：${turn.answer}`)
  }
  lines.push('', '请基于以上内容继续；如果信息不足，请直接说明。')
  const text = lines.join('\n')
  return Array.from(text).length <= MAX_SESSION_TEXT_LENGTH
    ? text
    : `${Array.from(text).slice(0, MAX_SESSION_TEXT_LENGTH - 1).join('')}…`
}

export interface SaveToNewSessionOptions {
  /** `ctx.get('sessions')`；可以是 undefined。 */
  sessions: unknown
  /** `ctx.get('workspaces')`；可选，用于把会话挂到当前工作区。 */
  workspaces?: unknown
  /** 当前对话的会话标识，用于取 cwd。 */
  sessionId: string
  /** `buildSessionText` 的结果。 */
  text: string
  /** 选中内容，只用于生成默认标题。 */
  selection?: string
  /** 期望标题；创建成功后用宿主接受的标题覆盖返回值。 */
  title?: string
  /** 保存超时；默认 SAVE_TIMEOUT_MS，测试可缩短。 */
  timeoutMs?: number
}

/**
 * 创建新会话并发送整理文本。失败时抛出带「哪一步、为什么、怎么继续」的错误；
 * 已创建但发送失败时，错误信息会说明会话已经存在，避免用户误以为没有副作用。
 */
export async function saveToNewSession(options: SaveToNewSessionOptions): Promise<SaveSessionResult> {
  const sessions = options.sessions as SessionsLike | undefined
  if (!hasSessionService(sessions)) {
    throw new Error('当前环境没有会话服务：无法保存为新会话；可先复制内容，再手动新开会话。')
  }
  const service = sessions as SessionsLike
  if (options.text.trim() === '') {
    throw new Error('没有可保存的内容：请先等首答完成后再试。')
  }

  const cwd = cwdOf(service, options.sessionId)
  const workspaceId = workspaceIdFor(options.workspaces, cwd)
  const createOptions = workspaceId !== undefined
    ? { workspaceId }
    : cwd !== undefined
      ? { cwd }
      : {}

  const timeoutMs = options.timeoutMs ?? SAVE_TIMEOUT_MS
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  const timeoutError = new Error(
    `保存超时：${Math.round(timeoutMs / 1000)} 秒内没有完成；会话可能已创建，可在左侧列表查看。`,
  )
  const aborted = new Promise<never>((_, reject) => {
    controller.signal.addEventListener('abort', () => reject(timeoutError), { once: true })
  })
  // 超时 promise 可能没有正在等待它的 race 竞争者，先挂一个空 catch，避免 unhandled rejection。
  aborted.catch(() => {})
  const deadline = <T>(promise: Promise<T>): Promise<T> => Promise.race([promise, aborted])

  let created: string
  try {
    created = await deadline(service.create(createOptions))
  } catch (error) {
    const hint = error === timeoutError ? '会话可能已创建，可在左侧列表查看。' : '请检查当前工作区是否可用后重试。'
    clearTimeout(timer)
    throw new Error(`创建新会话失败：${messageOf(error)}；${hint}`)
  }

  let reference: SessionReferenceLike
  try {
    reference = service.retain(created, { source: 'controllerOperation', signal: controller.signal })
  } catch (error) {
    clearTimeout(timer)
    throw new Error(`打开新会话失败：${messageOf(error)}；会话可能已创建，可在左侧列表查看。`)
  }

  try {
    try {
      await deadline(reference.ready)
    } catch (error) {
      throw new Error(`打开新会话失败：${messageOf(error)}；会话可能已创建，可在左侧列表查看。`)
    }
    const session = reference.binding?.session
    if (session === undefined) {
      throw new Error('新会话没有绑定成功：无法发送内容；可在左侧列表手动打开该会话。')
    }
    let sent: { ok: boolean; error?: { message?: string } }
    try {
      sent = await deadline(session.prompt([{ type: 'text', text: options.text }], 'queue', controller.signal))
    } catch (error) {
      throw new Error(`发送内容失败：${messageOf(error)}；会话已创建，可在左侧列表查看。`)
    }
    if (!sent.ok) {
      throw new Error(`发送内容失败：${sent.error?.message ?? '未知错误'}；会话已创建，可在左侧列表查看。`)
    }
    let title = options.title ?? sessionTitleOf(options.selection ?? options.text)
    try {
      const renamed = await deadline(session.rename(title))
      if (renamed.ok && renamed.value !== undefined) title = renamed.value.title
    } catch {
      // 命名是锦上添花；失败或超时不影响已发送的内容。
    }
    return { sessionId: created, title }
  } finally {
    clearTimeout(timer)
    try {
      reference.release()
    } catch {
      // 清理失败不改变「是否已创建/已发送」的结论；避免覆盖上面更有用的错误。
    }
  }
}
