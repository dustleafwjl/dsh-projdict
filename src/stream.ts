/**
 * 模型输出的三行流式切分器（PD-02 R-UX-002）。
 *
 * 模型按「项目义：…」「通用义：…」「依据：…」三行作答。模型流式吐字时，这里把
 * 逐段到达的原始文字按行标记切开：标记前的不下发，「项目义：」后到「通用义：」前
 * 归项目义，「通用义：」后到「依据：」前归通用义，「依据：」之后（条目编号）不下发。
 * 下发文字与 explain.ts 的 parseAnswer 同口径：容忍行首的列表符号与 `**` 加粗装饰，
 * 去掉 `**` 加粗标记；标记只认行首，正文里恰好含「项目义」等字样不受影响。
 *
 * 标记本身可能跨 chunk 到达，所以内部有缓冲：行首片段只要还可能是某个标记行
 * （含装饰前缀）的开头，就先扣住不放。整段答完后的权威结果仍以 explain.ts 的
 * parseAnswer 为准（done 事件），本切分器只影响「流式期间显示什么」，允许被 done 覆盖。
 */

/** 三行的行首标记。半角冒号与全角冒号都认。 */
const SENSE_MARKER = '项目义'
const GENERAL_MARKER = '通用义'
const EVIDENCE_MARKER = '依据'
const COLONS = ['：', ':'] as const
const MARKERS = [SENSE_MARKER, GENERAL_MARKER, EVIDENCE_MARKER] as const

/** 一段切分结果；两段都可能为空串。 */
export interface StreamSplit {
  senseDelta: string
  generalDelta: string
}

export interface SenseSplitter {
  /** 喂入一段模型增量，返回本次应当下发的两层文字增量。 */
  feed(delta: string): StreamSplit
}

/** 去掉加粗标记，与 parseAnswer 的 cleanLine 同口径。 */
function cleanStreamText(text: string): string {
  return text.replace(/\*\*/g, '')
}

/** 去掉行首的空白、列表符号与加粗装饰（parseAnswer 的 cleanLine 前半段）。 */
function stripDecoration(text: string): string {
  let out = text
  for (;;) {
    const before = out
    out = out.replace(/^\s+/, '')
    out = out.replace(/^[-*+]\s+/, '')
    out = out.replace(/^\*+/, '')
    if (out === before) break
  }
  return out
}

/**
 * 候选行的完整清理口径，与 explain.ts 的 cleanLine 一致：行首装饰剥掉，
 * `**` 全文去掉（parseAnswer 容忍 `**项目义**：内容` 这类写法）。
 */
function cleanCandidateLine(text: string): string {
  return stripDecoration(text).replace(/\*\*/g, '')
}

export function createSenseSplitter(): SenseSplitter {
  let buffer = ''
  /** 当前处于哪一段：sense / general / evidence（之后不再下发）；null 表示还没见到任何标记。 */
  let stage: 'sense' | 'general' | 'evidence' | null = null

  const feed = (delta: string): StreamSplit => {
    buffer += delta
    let senseDelta = ''
    let generalDelta = ''
    for (;;) {
      if (stage === null) {
        // 还没进任何行：按 cleanLine 口径识别行首标记（容忍列表符号、加粗与空白装饰）。
        const cleaned = cleanCandidateLine(buffer)
        if (cleaned === '') break
        const matched = matchMarker(cleaned)
        if (matched !== null) {
          stage = matched
          buffer = cleaned.slice(markerLength(matched) + 1).replace(/^\s+/, '')
          continue
        }
        if (isMarkerBeginning(buffer)) break
        // 这一行确定不是标记行：parseAnswer 会跳过它继续扫后面的行，这里同样只丢到行尾。
        // 整行还没到齐（后面没有换行）时全丢，等价于等下一拍再判。
        const newlineAt = buffer.indexOf('\n')
        buffer = newlineAt === -1 ? '' : buffer.slice(newlineAt + 1)
        continue
      }
      if (stage === 'evidence') {
        // 依据行只有条目编号，不再下发；缓冲清空即可。
        buffer = ''
        break
      }
      // 在 sense / general 段里：找下一个「标记行」的位置，标记前的文字放行。
      const nextMarkerAt = findNextMarkerLine(buffer)
      if (nextMarkerAt === -1) {
        // 没有下一个标记行：放行大部分文字，但末尾可能是半个标记行的开头，先扣住。
        const safeLength = safeReleaseLength(buffer)
        if (safeLength > 0) {
          const released = cleanStreamText(buffer.slice(0, safeLength))
          buffer = buffer.slice(safeLength)
          if (stage === 'sense') senseDelta += released
          else generalDelta += released
        }
        break
      }
      // 到下一个标记行为止的文字都归当前层；行尾换行留给标记处理，不放行。
      let lineEnd = nextMarkerAt
      if (lineEnd > 0 && buffer[lineEnd - 1] === '\n') lineEnd -= 1
      if (lineEnd > 0 && buffer[lineEnd - 1] === '\r') lineEnd -= 1
      const released = cleanStreamText(buffer.slice(0, lineEnd))
      buffer = buffer.slice(nextMarkerAt)
      if (stage === 'sense') senseDelta += released
      else generalDelta += released
      // 缓冲区开头就是下一个标记行：按 cleanLine 口径切段后回到循环开头处理。
      const cleaned = cleanCandidateLine(buffer)
      const matched = matchMarker(cleaned)
      if (matched === null) break
      stage = matched
      buffer = cleaned.slice(markerLength(matched) + 1).replace(/^\s+/, '')
      continue
    }
    return { senseDelta, generalDelta }
  }

  return { feed }
}

function markerLength(name: 'sense' | 'general' | 'evidence'): number {
  return name === 'sense' ? SENSE_MARKER.length : name === 'general' ? GENERAL_MARKER.length : EVIDENCE_MARKER.length
}

/** 尝试识别「标记 + 冒号」，返回匹配到的标记名；没匹配到返回 null。 */
function matchMarker(text: string): 'sense' | 'general' | 'evidence' | null {
  const named: readonly [string, 'sense' | 'general' | 'evidence'][] = [
    [SENSE_MARKER, 'sense'],
    [GENERAL_MARKER, 'general'],
    [EVIDENCE_MARKER, 'evidence'],
  ]
  for (const [marker, name] of named) {
    if (!text.startsWith(marker)) continue
    return COLONS.some(colon => text.slice(marker.length).startsWith(colon)) ? name : null
  }
  return null
}

/**
 * 缓冲区是否「还可能成为一个标记行」：按 cleanLine 口径清理后为空（纯装饰/空白尾巴）
 * 也算，因为装饰后面可能跟着标记；否则须是某个标记的前缀（含恰好等于标记、冒号还没到）。
 * 这里把单个 `*` 也去掉，只影响「扣不扣住」的判断：`**项目义**` 这种标记词两侧的
 * 加粗在逐字到达时，末尾会短暂留下落单的 `*`，不去掉就会误判成「不是标记行」提前放行。
 */
function isMarkerBeginning(text: string): boolean {
  const decorated = cleanCandidateLine(text).replace(/\*/g, '')
  if (decorated === '') return true
  return MARKERS.some(marker => marker.startsWith(decorated))
}

/** 在缓冲区里找下一个「标记行」的位置：行首按 cleanLine 口径能完整认出「标记+冒号」才算；找不到返回 -1。 */
function findNextMarkerLine(buffer: string): number {
  let from = 0
  for (;;) {
    const nl = buffer.indexOf('\n', from)
    if (nl === -1) return -1
    if (matchMarker(cleanCandidateLine(buffer.slice(nl + 1))) !== null) return nl
    from = nl + 1
  }
}

/**
 * 末尾安全放行长度：最后一个行片段若「还可能成为标记行」，从行首（连同它前面的
 * 换行，下一拍行首判定要靠它）整段扣住；否则放行全部文字。
 */
function safeReleaseLength(buffer: string): number {
  let length = buffer.length
  if (buffer.endsWith('\n') || buffer.endsWith('\r')) length -= 1
  const lastNewline = buffer.lastIndexOf('\n')
  const tail = buffer.slice(lastNewline + 1)
  if (isMarkerBeginning(tail)) length = Math.min(length, lastNewline === -1 ? 0 : lastNewline)
  return Math.max(0, length)
}
