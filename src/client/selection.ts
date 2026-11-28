/**
 * 选区的读取与过滤。规格 R-QUERY-001、R-QUERY-002。
 *
 * 只接受落在**同一个对话节点**里的选区：每个节点的容器带 `data-chat-flow-key`，
 * 全选跨多段时两端点落在不同节点里，不出入口。选区不在输入框、可编辑区域或本插件界面内。
 */

export const MIN_SELECTION_LENGTH = 1
export const MAX_SELECTION_LENGTH = 2000
/** 随请求带上的所在消息文字的上限。 */
export const MAX_MESSAGE_TEXT_LENGTH = 2000

/** 对话节点（一条消息或一个部分）的容器。 */
export const CHAT_NODE_SELECTOR = '[data-chat-flow-key]'
const CONVERSATION_SELECTOR = '[data-conversation-session]'
const OWN_UI_SELECTOR = '[data-dsh-projdict]'
const EDITABLE_SELECTOR = 'input, textarea, [contenteditable=""], [contenteditable="true"], [contenteditable="plaintext-only"]'
const CODE_SELECTOR = 'pre, code'

export interface Rect {
  left: number
  top: number
  right: number
  bottom: number
}

export interface SelectionSnapshot {
  /** 去首尾空白后的选中文字。 */
  text: string
  /** 选区的并集矩形，视口坐标。 */
  rect: Rect
  /** 选区是否落在代码块里。 */
  insideCodeBlock: boolean
  /** 选区所在对话的会话标识，从对话容器的 data-conversation-session 读出。 */
  sessionId: string
  /** 选区所在节点的轮次号；节点上没有时为空。 */
  turn: number | undefined
  /** 选区所在节点的可见文字，截到上限。 */
  messageText: string
  /** 选区所在的对话节点。只在本插件内部使用，不进请求体。 */
  node: Element
}

export type SelectionRejectReason =
  | 'empty'
  | 'too-long'
  | 'own-ui'
  | 'editable'
  | 'outside-conversation'
  | 'crosses-nodes'

export type SelectionRead =
  | { ok: true; value: SelectionSnapshot }
  | { ok: false; reason: SelectionRejectReason }

/** 字数按码点计，去首尾空白后必须在 1 到 2000 之间。 */
export function selectionLength(text: string): number {
  return Array.from(text.trim()).length
}

function elementOf(node: Node | null): Element | null {
  if (node === null) return null
  return node.nodeType === Node.TEXT_NODE ? node.parentElement : (node as Element)
}

function toTurn(value: string | null): number | undefined {
  if (value === null || value.trim() === '') return undefined
  const parsed = Number(value)
  return Number.isInteger(parsed) ? parsed : undefined
}

/** 读当前选区。接受时返回快照，否则返回拒绝原因。 */
export function readSelection(doc: Document = document): SelectionRead {
  const selection = doc.getSelection()
  if (selection === null || selection.rangeCount === 0) return { ok: false, reason: 'empty' }
  const range = selection.getRangeAt(0)
  if (range.collapsed) return { ok: false, reason: 'empty' }
  const text = selection.toString().trim()
  const length = selectionLength(text)
  if (length < MIN_SELECTION_LENGTH) return { ok: false, reason: 'empty' }
  if (length > MAX_SELECTION_LENGTH) return { ok: false, reason: 'too-long' }

  const start = elementOf(range.startContainer)
  const end = elementOf(range.endContainer)
  if (start === null || end === null) return { ok: false, reason: 'empty' }
  if (start.closest(OWN_UI_SELECTOR) !== null || end.closest(OWN_UI_SELECTOR) !== null) {
    return { ok: false, reason: 'own-ui' }
  }
  if (start.closest(EDITABLE_SELECTOR) !== null || end.closest(EDITABLE_SELECTOR) !== null) {
    return { ok: false, reason: 'editable' }
  }
  const startNode = start.closest(CHAT_NODE_SELECTOR)
  const endNode = end.closest(CHAT_NODE_SELECTOR)
  if (startNode === null || endNode === null) return { ok: false, reason: 'outside-conversation' }
  if (startNode !== endNode) return { ok: false, reason: 'crosses-nodes' }

  const rect = range.getBoundingClientRect()
  if (rect.width === 0 && rect.height === 0) return { ok: false, reason: 'empty' }
  const conversation = startNode.closest(CONVERSATION_SELECTOR)
  // 取不到会话标识就不出入口：工作区根要由 Host 从会话标识取，没有它就无从解释（plan 的 K4）。
  const sessionId = conversation?.getAttribute('data-conversation-session') ?? ''
  if (sessionId === '') return { ok: false, reason: 'outside-conversation' }
  return {
    ok: true,
    value: {
      text,
      rect: { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom },
      insideCodeBlock: start.closest(CODE_SELECTOR) !== null || end.closest(CODE_SELECTOR) !== null,
      sessionId,
      turn: toTurn(startNode.getAttribute('data-chat-turn')),
      messageText: ((startNode as HTMLElement).innerText ?? '').trim().slice(0, MAX_MESSAGE_TEXT_LENGTH),
      node: startNode,
    },
  }
}
