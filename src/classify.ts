/**
 * 来源识别，纯函数。规格 R-QUERY-004 到 R-QUERY-008。
 *
 * 固定顺序：报错日志 → 代码标识符 → 文档术语 → 自然语言，先命中先定。
 * 判定线索全部是启发式，不追求完美；准确率的要求见 AC-004。
 */

import type { SourceKind } from './shared.ts'

/** 报错日志：以 Error / Exception 结尾的词。 */
const ERROR_WORD = /\b[\w$]*(?:Error|Exception)\b/
/** 独立的 Traceback（Python 堆栈的开头）。 */
const TRACEBACK = /\bTraceback\b/
/** 堆栈行里的「文件路径:行号」，允许再带一列列号。 */
const STACK_LINE = /(?:^|[\s(])(?:[A-Za-z]:[\\/]|\/|\.{0,2}[\\/])?[\w.$@+-]+(?:[\\/][\w.$@+-]+)*\.[A-Za-z0-9]+:\d+(?::\d+)?/
/** 日志级别前缀。 */
const LOG_LEVEL = /^(?:ERROR|WARN|WARNING|INFO|DEBUG|FATAL)\b/

/** 同一词里既有小写又有大写。 */
const HAS_BOTH_CASES = /[a-z].*[A-Z]|[A-Z].*[a-z]/
/** 下划线、数字、点号、双冒号、调用括号。 */
const IDENTIFIER_PUNCTUATION = /[_0-9.:]|\(\)/
/** 代码块内整体是单个标识符（字母、数字、下划线，可带连字符）。 */
const BARE_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_-]*$/

export interface ClassifyInput {
  /** 去首尾空白后的选中文字。 */
  text: string
  /** 选区是否落在代码块内。 */
  insideCodeBlock: boolean
  /** 术语表里已解析出的词条名。命中即判文档术语。 */
  glossaryTerms?: ReadonlySet<string>
}

/** 词的个数，按空白切分。中文整句算一个词。 */
export function wordCount(text: string): number {
  const trimmed = text.trim()
  return trimmed === '' ? 0 : trimmed.split(/\s+/).length
}

/** 汉字个数（含中文标点不算，只数 CJK 统一表意文字）。 */
export function chineseCharacterCount(text: string): number {
  let count = 0
  for (const character of text) {
    const code = character.codePointAt(0) ?? 0
    if (code >= 0x4e00 && code <= 0x9fff) count += 1
  }
  return count
}

function looksLikeErrorLog(text: string): boolean {
  const trimmed = text.trim()
  return ERROR_WORD.test(trimmed)
    || TRACEBACK.test(trimmed)
    || STACK_LINE.test(trimmed)
    || LOG_LEVEL.test(trimmed)
}

function looksLikeIdentifier(text: string, insideCodeBlock: boolean): boolean {
  // 含空白分隔的多个词就不是标识符，直接排除。
  if (wordCount(text) !== 1) return false
  if (HAS_BOTH_CASES.test(text)) return true
  if (IDENTIFIER_PUNCTUATION.test(text)) return true
  // 代码块内纯小写或纯大写的单个词也算标识符；代码块外不算（hydration、PRD 属文档术语）。
  return insideCodeBlock && BARE_IDENTIFIER.test(text)
}

function looksLikeDocumentTerm(
  text: string,
  insideCodeBlock: boolean,
  glossaryTerms: ReadonlySet<string>,
): boolean {
  if (glossaryTerms.has(text)) return true
  if (insideCodeBlock) return false
  const hanzi = chineseCharacterCount(text)
  const words = wordCount(text)
  // 含汉字的按汉字数判；纯英文按词的个数判。含空白的中文句子要求词与汉字都不超限。
  if (hanzi > 0) return hanzi <= 12 && (!/\s/.test(text) || words <= 4)
  return words <= 4
}

/** 判定来源类型。 */
export function classify(input: ClassifyInput): SourceKind {
  const text = input.text.trim()
  if (looksLikeErrorLog(text)) return '报错日志'
  if (looksLikeIdentifier(text, input.insideCodeBlock)) return '代码标识符'
  if (looksLikeDocumentTerm(text, input.insideCodeBlock, input.glossaryTerms ?? new Set())) return '文档术语'
  return '自然语言'
}
