/**
 * 发起解释请求、读事件流、中止。
 *
 * 请求是同源 POST，响应是 SSE：每条事件的 `event` 等于它的 `type`，`data` 是整个事件的 JSON。
 * 路径与 Host 的 `ROUTE_PATH` 相同，测试里有断言守着两边一致。
 */

import type { ExplainEvent, ExplainRequest, FollowupEvent, FollowupRequest } from '../shared.ts'

export const EXPLAIN_PATH = '/plugins/dsh-projdict/explain'
export const FOLLOWUP_PATH = '/plugins/dsh-projdict/followup'

export async function requestExplanation(
  body: ExplainRequest,
  onEvent: (event: ExplainEvent) => void,
  signal: AbortSignal,
): Promise<void> {
  const response = await fetch(EXPLAIN_PATH, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
    body: JSON.stringify(body),
    signal,
  })
  if (!response.ok || response.body === null) {
    throw new Error(`解释请求失败（HTTP ${response.status}）`)
  }
  await readEventStream(response.body, onEvent)
}

/** 发起一次追问；响应是普通文本的 SSE。 */
export async function requestFollowup(
  body: FollowupRequest,
  onEvent: (event: FollowupEvent) => void,
  signal: AbortSignal,
): Promise<void> {
  const response = await fetch(FOLLOWUP_PATH, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
    body: JSON.stringify(body),
    signal,
  })
  if (!response.ok || response.body === null) {
    throw new Error(`追问请求失败（HTTP ${response.status}）`)
  }
  await readEventStream<FollowupEvent>(response.body, onEvent)
}

/** 逐条解析 SSE 事件流；不是完整事件块的残余文本留到下一块。 */
export async function readEventStream<T extends { type: string }>(
  stream: ReadableStream<Uint8Array>,
  onEvent: (event: T) => void,
): Promise<void> {
  const reader = stream.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  const drain = (final: boolean): void => {
    let boundary = buffer.indexOf('\n\n')
    while (boundary !== -1) {
      const block = buffer.slice(0, boundary)
      buffer = buffer.slice(boundary + 2)
      const event = parseEventBlock<T>(block)
      if (event !== null) onEvent(event)
      boundary = buffer.indexOf('\n\n')
    }
    if (final && buffer.trim() !== '') {
      const event = parseEventBlock<T>(buffer)
      buffer = ''
      if (event !== null) onEvent(event)
    }
  }
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n')
      drain(false)
    }
    buffer += decoder.decode()
    drain(true)
  } finally {
    reader.releaseLock()
  }
}

function parseEventBlock<T extends { type: string }>(block: string): T | null {
  let type = ''
  const data: string[] = []
  for (const line of block.split('\n')) {
    if (line.startsWith('event:')) type = line.slice(6).trim()
    else if (line.startsWith('data:')) data.push(line.slice(5).trimStart())
  }
  if (type === '' || data.length === 0) return null
  try {
    const parsed: unknown = JSON.parse(data.join('\n'))
    return typeof parsed === 'object' && parsed !== null && (parsed as { type?: unknown }).type === type
      ? (parsed as T)
      : null
  } catch {
    return null
  }
}
