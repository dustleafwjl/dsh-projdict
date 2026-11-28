/**
 * 项目术语表（`.dsh/glossary.md`）的解析，纯函数。规格 R-COMMON-008、R-COMMON-010、§2 的字段表。
 *
 * 格式是人类可读的 Markdown：二级标题是词条名，其下的行以「- 项目义：」这类前缀开头。
 * 缺「项目义」行的词条视为无效词条，不参与命中。一个有效词条都没有、但文件内容非空时判为解析失败。
 */

export interface GlossaryEntry {
  /** 词条名，去首尾空白后 1–200 字符。 */
  term: string
  /** 必有：一行，以「项目义：」开头。 */
  projectSense: string
  /** 一行，以「通用义：」开头。 */
  generalSense?: string
  /** 一行，以「确认人：」开头。 */
  confirmedBy?: string
  /** 一行，形如 2026-11-28。 */
  confirmedAt?: string
}

export interface GlossaryParseResult {
  entries: GlossaryEntry[]
  /** 文件存在、内容非空，但没有解析出任何有效词条。 */
  failed: boolean
}

/** 词条名的长度上限，对应字段表。 */
export const MAX_TERM_LENGTH = 200

const FIELD_PREFIXES = {
  projectSense: '项目义：',
  generalSense: '通用义：',
  confirmedBy: '确认人：',
  confirmedAt: '确认时间：',
} as const

type FieldName = keyof typeof FIELD_PREFIXES

function fieldOf(line: string): { field: FieldName; value: string } | null {
  const trimmed = line.trim().replace(/^[-*+]\s+/, '')
  for (const [field, prefix] of Object.entries(FIELD_PREFIXES) as [FieldName, string][]) {
    if (trimmed.startsWith(prefix)) {
      return { field, value: trimmed.slice(prefix.length).trim() }
    }
  }
  return null
}

/** 解析术语表内容。 */
export function parseGlossary(text: string): GlossaryParseResult {
  const entries: GlossaryEntry[] = []
  let current: { term: string; fields: Partial<Record<FieldName, string>> } | null = null

  const flush = (): void => {
    if (current === null) return
    const projectSense = current.fields.projectSense
    if (projectSense !== undefined && projectSense !== '') {
      entries.push({
        term: current.term,
        projectSense,
        generalSense: current.fields.generalSense,
        confirmedBy: current.fields.confirmedBy,
        confirmedAt: current.fields.confirmedAt,
      })
    }
    current = null
  }

  for (const line of text.split(/\r?\n/)) {
    const heading = /^##\s+(.+?)\s*$/.exec(line)
    if (heading !== null) {
      flush()
      const term = (heading[1] ?? '').trim()
      if (term !== '' && Array.from(term).length <= MAX_TERM_LENGTH) {
        current = { term, fields: {} }
      }
      continue
    }
    if (current === null) continue
    const field = fieldOf(line)
    if (field !== null && field.value !== '') current.fields[field.field] = field.value
  }
  flush()

  return { entries, failed: entries.length === 0 && text.trim() !== '' }
}

/** 词条名到词条的映射，区分大小写。 */
export function glossaryIndex(entries: readonly GlossaryEntry[]): Map<string, GlossaryEntry> {
  const index = new Map<string, GlossaryEntry>()
  for (const entry of entries) index.set(entry.term, entry)
  return index
}
