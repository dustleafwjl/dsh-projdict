/**
 * 会话标识的来源。做法同 DSH 自己的停止快捷键：从选区所在节点向上找带
 * `data-conversation-session` 的对话容器，再读它的值（plan 的 K4）。
 *
 * 页面上可能有多个这样的容器（侧栏聊天页签），所以要取选区所在节点的 `closest`，
 * 不能全页取第一个。取不到就不出入口：工作区根要由 Host 从会话标识取。
 */

export const CONVERSATION_SELECTOR = '[data-conversation-session]'

/** 选区所在对话的会话标识；不在对话容器内时返回空串。 */
export function sessionIdAt(element: Element): string {
  return element.closest(CONVERSATION_SELECTOR)?.getAttribute('data-conversation-session') ?? ''
}
