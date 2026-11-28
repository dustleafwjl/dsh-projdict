/**
 * 由会话标识取会话、工作区根与最近 N 轮消息文字。规格 R-COMMON-007、R-QUERY-012。
 *
 * 会话消息来自 `session.deriveMessages()`，顺序最旧到最新。消息没有轮次号，
 * 所以「轮」按角色顺序切分：一条真人提问起到下一条真人提问之前算一轮（plan 的 K5）。
 * 注入的上下文（source.kind 为 runtime-context）与工具结果不单独成轮。
 */

import type { DegradedReason } from './shared.ts'

/** 消息里取文字用到的形状，只有实际用到的字段。 */
export interface MessageLike {
  role: string
  source?: { kind?: string }
  content: readonly { type: string; text?: string }[]
}

export interface SessionLike {
  header?: { cwd?: string }
  deriveMessages(): readonly MessageLike[]
}

export interface SessionsLike {
  get(id: string): SessionLike | undefined
}

export interface WorkingDirectoryLike {
  /** 生效的工作目录；取不到时返回空串。 */
  get(session: SessionLike): string
}

export interface Workspace {
  name: string
  /** 进程路径，已规范化。 */
  path: string
}

/** 每轮注入的字符上限。 */
export const TURN_TEXT_LIMIT = 800

/** 一条消息的纯文本：拼接所有文本块。 */
export function messageText(message: MessageLike): string {
  const parts: string[] = []
  for (const block of message.content) {
    if (block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
  }
  return parts.join('')
}

/** 是否是一条真人提问：注入的上下文与工具结果都不算。 */
export function isHumanTurnStart(message: MessageLike): boolean {
  if (message.role !== 'user') return false
  const kind = message.source?.kind
  return kind === undefined || kind === 'user' || kind === 'retry'
}

/** 把消息切成轮次，返回每轮的文字。没有文字的轮次不返回。 */
export function sessionTurns(messages: readonly MessageLike[]): string[] {
  const turns: string[] = []
  let current: string[] | null = null
  const flush = (): void => {
    if (current === null) return
    const text = current.join('\n').trim()
    if (text !== '') turns.push(text.slice(0, TURN_TEXT_LIMIT))
    current = null
  }
  for (const message of messages) {
    if (isHumanTurnStart(message)) {
      flush()
      current = []
    }
    if (current === null) continue
    const text = messageText(message).trim()
    if (text !== '') current.push(text)
  }
  flush()
  return turns
}

/**
 * 选出要注入的最近 N 轮，选区所在那一轮固定占第 1 个名额，其余从最新往前取。
 * 会话里找不到包含选中内容的轮次时，用 Client 带来的所在消息文字补一个名额。
 * 返回的顺序是：选区所在轮 → 其余轮从新到旧。截断时排在后面的先被截。
 */
export function selectRecentTurns(
  turns: readonly string[],
  selectionText: string,
  clientMessageText: string,
  recentTurns: number,
): string[] {
  if (recentTurns <= 0) return []
  const needle = selectionText.trim()
  let selectionIndex = -1
  if (needle !== '') {
    for (let index = turns.length - 1; index >= 0; index -= 1) {
      if (turns[index]?.includes(needle) === true) {
        selectionIndex = index
        break
      }
    }
  }

  const selected: string[] = []
  if (selectionIndex >= 0) {
    selected.push(turns[selectionIndex] ?? '')
  } else {
    const fallback = clientMessageText.trim()
    if (fallback !== '') selected.push(fallback.slice(0, TURN_TEXT_LIMIT))
  }

  for (let index = turns.length - 1; index >= 0 && selected.length < recentTurns; index -= 1) {
    if (index === selectionIndex) continue
    const text = turns[index]
    if (text === undefined || text === '') continue
    selected.push(text)
  }
  return selected.slice(0, recentTurns)
}

/** 工作区名：取路径的最后一段。 */
export function workspaceName(path: string): string {
  const parts = path.split(/[\\/]/).filter(part => part !== '')
  return parts[parts.length - 1] ?? path
}

export type WorkspaceResolution =
  | { kind: 'ok'; workspace: Workspace }
  | { kind: 'none'; reason: DegradedReason }

/**
 * 由会话取工作区根：优先生效的工作目录，取不到时退回会话头里的原始项目根。
 * 会话不存在或两者都没有，按「无工作区」处理。
 */
export function resolveWorkspace(
  sessions: SessionsLike,
  workingDirectory: WorkingDirectoryLike,
  sessionId: string,
): WorkspaceResolution {
  const session = sessions.get(sessionId)
  if (session === undefined) return { kind: 'none', reason: '无工作区' }
  let path = ''
  try {
    path = workingDirectory.get(session) ?? ''
  } catch {
    path = ''
  }
  if (path.trim() === '') path = session.header?.cwd ?? ''
  if (path.trim() === '') return { kind: 'none', reason: '无工作区' }
  return { kind: 'ok', workspace: { name: workspaceName(path), path } }
}
