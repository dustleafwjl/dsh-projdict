/**
 * 项目上下文：读取范围的守住、项目元文件、工作区检索、token 估算与截断、条目组装。
 * 规格 R-COMMON-004 到 R-COMMON-011、R-QUERY-009 到 R-QUERY-012。
 *
 * 读取一律经 `ctx.fs`，以工作区根为基准；每个落点在读取前都先 `resolve` 成规范路径，
 * 再按路径分段判断是否在工作区根之内。遍历中指向工作区之外的链接条目直接跳过，不算越界。
 */

import path from 'node:path'
import type { TestSwitches } from './config.ts'
import type { GlossaryEntry } from './glossary.ts'
import type { ContextEntry, ContextEntryKind, DegradedReason, SourceKind } from './shared.ts'
import type { Workspace } from './session.ts'

export interface FsTargetLike {
  readonly targetKey: string
  readonly displayPath?: string
}

export interface FsInfoLike {
  type: string
  size?: number
}

export interface FsDirEntryLike {
  name: string
  type: string
  target: FsTargetLike
  size?: number
}

/** `ctx.fs` 里用到的部分。测试用假对象实现同一形状。 */
export interface FsLike {
  resolve(candidate: string, opts?: { cwd?: string; signal?: AbortSignal }): Promise<FsTargetLike>
  processPath(target: FsTargetLike): string
  stat(target: FsTargetLike, signal?: AbortSignal): Promise<FsInfoLike | undefined>
  readText(target: FsTargetLike, signal?: AbortSignal): Promise<string>
  listDir(target: FsTargetLike, signal?: AbortSignal): Promise<FsDirEntryLike[]>
}

/** 项目元文件：说明文件与依赖清单，各取第一个存在的。 */
export const README_CANDIDATES = ['README.md', 'README'] as const
export const MANIFEST_CANDIDATES = ['package.json', 'pyproject.toml', 'Cargo.toml', 'go.mod'] as const
/** 说明文件取前 40 行。 */
export const META_LINE_LIMIT = 40
/** 单个文件超过 512KB 不读。 */
export const MAX_FILE_BYTES = 512 * 1024
/** 定义与引用各取最靠前的 3 处。 */
export const MAX_HITS = 3
/** 定义上下文：命中行前后各取几行。 */
export const DEFINITION_BEFORE = 3
export const DEFINITION_AFTER = 5
/** 遍历的目录深度上限，防链接环与过深的树。 */
export const MAX_DEPTH = 12

/** 遍历时跳过的目录名。 */
const IGNORED_DIRECTORIES: ReadonlySet<string> = new Set([
  'node_modules', 'dist', 'build', 'out', 'coverage', 'target', 'vendor',
  '__pycache__', '.next', '.nuxt', '.cache', '.turbo', '.venv', 'venv',
])

/** 只处理代码类扩展名。 */
const CODE_EXTENSIONS: ReadonlySet<string> = new Set([
  '.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs',
  '.py', '.rs', '.go', '.java', '.kt', '.kts', '.c', '.h', '.cc', '.cpp', '.hpp',
  '.cs', '.rb', '.php', '.swift', '.scala', '.sh', '.ps1', '.sql',
])

/** token 估算：汉字与全角标点每个计 1，其余字符每 4 个计 1，向上取整。 */
export function estimateTokens(text: string): number {
  let wide = 0
  let rest = 0
  for (const character of text) {
    const code = character.codePointAt(0) ?? 0
    const isWide = (code >= 0x4e00 && code <= 0x9fff)
      || (code >= 0x3000 && code <= 0x303f)
      || (code >= 0xff00 && code <= 0xffef)
    if (isWide) wide += 1
    else rest += 1
  }
  return wide + Math.ceil(rest / 4)
}

/** 把文本按前缀截到不超过给定 token 数（二分找最长前缀）。 */
export function truncateToTokens(text: string, limit: number): string {
  if (limit <= 0) return ''
  const characters = Array.from(text)
  if (estimateTokens(text) <= limit) return text
  let low = 0
  let high = characters.length
  while (low < high) {
    const middle = Math.ceil((low + high) / 2)
    if (estimateTokens(characters.slice(0, middle).join('')) <= limit) low = middle
    else high = middle - 1
  }
  return characters.slice(0, low).join('')
}

/**
 * 按预算截断条目：列表顺序就是保留优先级，排在后面的先被截。
 * 先截短最后一条，整条截没就丢掉它，再轮到前一条。编号重新连续编。
 */
export function applyTokenBudget(
  entries: readonly ContextEntry[],
  budget: number,
): { entries: ContextEntry[]; estimatedTokens: number } {
  const kept = entries.map(entry => ({ ...entry }))
  let total = kept.reduce((sum, entry) => sum + estimateTokens(entry.text), 0)
  while (total > budget && kept.length > 0) {
    const last = kept[kept.length - 1]
    if (last === undefined) break
    const others = total - estimateTokens(last.text)
    const room = budget - others
    if (room <= 0) {
      kept.pop()
      total = others
      continue
    }
    const truncated = truncateToTokens(last.text, room)
    if (truncated.trim() === '') {
      kept.pop()
      total = others
      continue
    }
    last.text = truncated
    total = others + estimateTokens(truncated)
  }
  return {
    entries: kept.map((entry, index) => ({ ...entry, id: index + 1 })),
    estimatedTokens: total,
  }
}

/** 规范比较用：解析成绝对路径，Windows 上大小写不敏感。 */
function forCompare(candidate: string): string {
  const resolved = path.resolve(candidate)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function separatorOf(candidate: string): string {
  return candidate.includes('\\') && !candidate.includes('/') ? '\\' : path.sep
}

/** 目标是否在根目录之内（按路径分段比较，不做字符串前缀）。根目录本身算在内。 */
export function isInsidePath(root: string, candidate: string): boolean {
  const relative = path.relative(forCompare(root), forCompare(candidate))
  if (relative === '') return true
  const separator = separatorOf(root)
  return relative !== '..' && !relative.startsWith(`..${separator}`) && !path.isAbsolute(relative)
}

/** 相对工作区根、用正斜杠表示的路径。 */
export function relativePosix(root: string, candidate: string): string {
  return path.relative(path.resolve(root), path.resolve(candidate)).split(/[\\/]/).filter(Boolean).join('/')
}

/** 一个打开的工作区。 */
export interface WorkspaceReader {
  readonly fs: FsLike
  /** 工作区根的规范路径。 */
  readonly path: string
  readonly target: FsTargetLike
  readonly signal: AbortSignal
}

/** 解析工作区根。根目录不可解析时抛错，由调用方按「检索失败」处理。 */
export async function openWorkspace(
  fs: FsLike,
  workspacePath: string,
  signal: AbortSignal,
): Promise<WorkspaceReader> {
  const target = await fs.resolve(workspacePath, { signal })
  const rootPath = fs.processPath(target)
  return { fs, path: rootPath, target, signal }
}

interface ResolvedFile {
  target: FsTargetLike
  /** 规范路径。 */
  canonical: string
}

/** 把一个相对路径解析到工作区内；落点在根之外、或解析失败时返回 null。 */
export async function resolveWithin(
  reader: WorkspaceReader,
  candidate: string,
): Promise<ResolvedFile | null> {
  const absolute = path.isAbsolute(candidate) ? candidate : path.join(reader.path, candidate)
  let target: FsTargetLike
  try {
    target = await reader.fs.resolve(absolute, { cwd: reader.path, signal: reader.signal })
  } catch {
    return null
  }
  const canonical = reader.fs.processPath(target)
  if (!isInsidePath(reader.path, canonical)) return null
  return { target, canonical }
}

export interface TextFile {
  canonical: string
  text: string
}

/**
 * 读取一个工作区内的文本文件。不存在、越界、不是普通文件、超过大小上限时返回 null。
 * 读取本身的错误也按不存在处理：项目元文件与术语表读不到不影响解释。
 */
export async function readWorkspaceText(
  reader: WorkspaceReader,
  candidate: string,
): Promise<TextFile | null> {
  const resolved = await resolveWithin(reader, candidate)
  if (resolved === null) return null
  try {
    const info = await reader.fs.stat(resolved.target, reader.signal)
    if (info === undefined || info.type !== 'file') return null
    if (info.size !== undefined && info.size > MAX_FILE_BYTES) return null
    const text = await reader.fs.readText(resolved.target, reader.signal)
    return { canonical: resolved.canonical, text }
  } catch {
    return null
  }
}

export interface GlossaryRead {
  /** 术语表相对路径；读不到时为空串。 */
  location: string
  entries: GlossaryEntry[]
  /** 文件存在、内容非空，但没有有效词条。 */
  failed: boolean
}

/** 读并解析术语表。越界与不存在都按「没有术语表」处理，不降级。 */
export async function readGlossary(
  reader: WorkspaceReader,
  glossaryPath: string,
  parse: (text: string) => { entries: GlossaryEntry[]; failed: boolean },
): Promise<GlossaryRead> {
  const file = await readWorkspaceText(reader, glossaryPath)
  if (file === null) return { location: '', entries: [], failed: false }
  const parsed = parse(file.text)
  return {
    location: relativePosix(reader.path, file.canonical),
    entries: parsed.entries,
    failed: parsed.failed,
  }
}

function firstLines(text: string, limit: number): string {
  return text.split(/\r?\n/).slice(0, limit).join('\n').trim()
}

interface ManifestSummary {
  name?: string
  description?: string
  dependencies: string[]
}

function summarizeManifest(fileName: string, text: string): string {
  if (fileName === 'package.json') {
    try {
      const parsed = JSON.parse(text) as Record<string, unknown>
      const summary: ManifestSummary = { dependencies: [] }
      if (typeof parsed.name === 'string') summary.name = parsed.name
      if (typeof parsed.description === 'string') summary.description = parsed.description
      const dependencies = parsed.dependencies
      if (typeof dependencies === 'object' && dependencies !== null) {
        summary.dependencies = Object.keys(dependencies)
      }
      const lines: string[] = []
      if (summary.name !== undefined) lines.push(`name: ${summary.name}`)
      if (summary.description !== undefined) lines.push(`description: ${summary.description}`)
      if (summary.dependencies.length > 0) lines.push(`dependencies: ${summary.dependencies.join(', ')}`)
      return lines.join('\n')
    } catch {
      return firstLines(text, META_LINE_LIMIT)
    }
  }
  // pyproject.toml、Cargo.toml、go.mod 都只取开头若干行，够说明名称与依赖即可。
  return firstLines(text, META_LINE_LIMIT)
}

export interface MetaFile {
  location: string
  text: string
}

/** 读项目元文件：说明文件与依赖清单各取第一个存在的。 */
export async function readMetaFiles(reader: WorkspaceReader): Promise<MetaFile[]> {
  const files: MetaFile[] = []
  for (const candidate of README_CANDIDATES) {
    const file = await readWorkspaceText(reader, candidate)
    if (file === null) continue
    const text = firstLines(file.text, META_LINE_LIMIT)
    if (text !== '') files.push({ location: relativePosix(reader.path, file.canonical), text })
    break
  }
  for (const candidate of MANIFEST_CANDIDATES) {
    const file = await readWorkspaceText(reader, candidate)
    if (file === null) continue
    const text = summarizeManifest(candidate, file.text)
    if (text !== '') files.push({ location: relativePosix(reader.path, file.canonical), text })
    break
  }
  return files
}

function escaped(identifier: string): string {
  return identifier.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** 该行是不是一个声明行：声明关键字紧接在标识符前面。 */
export function isDefinitionLine(line: string, identifier: string): boolean {
  const id = escaped(identifier)
  const declaration = new RegExp(`\\b(?:function|class|interface|type|enum|def|fn|func|struct|impl|trait|record|module|namespace)\\s+${id}\\b`)
  if (declaration.test(line)) return true
  const variable = new RegExp(`\\b(?:const|let|var|val)\\s+${id}\\s*(?:[=:])`)
  return variable.test(line)
}

function containsWord(line: string, identifier: string): boolean {
  return new RegExp(`(?:^|[^\\w$])${escaped(identifier)}(?:[^\\w$]|$)`).test(line)
}

function definitionWindow(lines: readonly string[], lineNumber: number): string {
  const start = Math.max(0, lineNumber - 1 - DEFINITION_BEFORE)
  const end = Math.min(lines.length, lineNumber + DEFINITION_AFTER)
  return lines.slice(start, end).join('\n').trim()
}

export interface RetrievalExcerpt {
  location: string
  text: string
}

export interface RetrievalResult {
  excerpts: RetrievalExcerpt[]
  degradedReason?: DegradedReason
}

interface Hit {
  file: string
  canonical: string
  lineNumber: number
  lines: readonly string[]
}

function extensionOf(name: string): string {
  return path.extname(name).toLowerCase()
}

interface WalkEntry {
  target: FsTargetLike
  canonical: string
  size: number | undefined
}

/** 遍历工作区里的代码文件。目录里的链接条目落点在根之外时跳过。 */
async function* walkCodeFiles(
  reader: WorkspaceReader,
  target: FsTargetLike,
  depth: number,
): AsyncGenerator<WalkEntry> {
  if (depth > MAX_DEPTH) return
  const entries = await reader.fs.listDir(target, reader.signal)
  for (const entry of entries) {
    if (reader.signal.aborted) return
    const canonical = reader.fs.processPath(entry.target)
    if (!isInsidePath(reader.path, canonical)) continue
    if (entry.type === 'directory') {
      if (entry.name.startsWith('.') || IGNORED_DIRECTORIES.has(entry.name)) continue
      yield* walkCodeFiles(reader, entry.target, depth + 1)
      continue
    }
    if (entry.type !== 'file') continue
    if (!CODE_EXTENSIONS.has(extensionOf(entry.name))) continue
    if (entry.size !== undefined && entry.size > MAX_FILE_BYTES) continue
    yield { target: entry.target, canonical, size: entry.size }
  }
}

/** 在一个文件里找定义行或引用行，命中即收。 */
async function scanFile(
  reader: WorkspaceReader,
  entry: WalkEntry,
  identifier: string,
  mode: 'definition' | 'reference',
  hits: Hit[],
): Promise<void> {
  let text: string
  try {
    text = await reader.fs.readText(entry.target, reader.signal)
  } catch {
    throw new Error('read failed')
  }
  const lines = text.split(/\r?\n/)
  const location = relativePosix(reader.path, entry.canonical)
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? ''
    const matched = mode === 'definition' ? isDefinitionLine(line, identifier) : containsWord(line, identifier)
    if (!matched) continue
    hits.push({ file: location, canonical: entry.canonical, lineNumber: index + 1, lines })
    if (hits.length >= MAX_HITS) return
  }
}

/** 定义检索；未命中时做引用检索。两种检索都取最靠前的 3 处。 */
export async function retrieveExcerpts(
  reader: WorkspaceReader,
  identifier: string,
): Promise<RetrievalExcerpt[]> {
  for (const mode of ['definition', 'reference'] as const) {
    const hits: Hit[] = []
    for await (const entry of walkCodeFiles(reader, reader.target, 0)) {
      if (reader.signal.aborted) return []
      await scanFile(reader, entry, identifier, mode, hits)
      if (hits.length >= MAX_HITS) break
    }
    if (hits.length > 0) {
      return hits.map(hit => ({
        location: `${hit.file}:${hit.lineNumber}`,
        text: definitionWindow(hit.lines, hit.lineNumber),
      }))
    }
  }
  return []
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(new Error('aborted'))
    }
    if (signal.aborted) {
      clearTimeout(timer)
      reject(new Error('aborted'))
      return
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

/** 带超时的工作区检索。只有代码标识符才检索；其他三类只带基线上下文。 */
export async function runRetrieval(
  reader: WorkspaceReader,
  options: {
    kind: SourceKind
    selection: string
    retrievalTimeoutMs: number
    switches: Pick<TestSwitches, 'retrievalDelayMs' | 'retrievalFail'>
    signal: AbortSignal
  },
): Promise<RetrievalResult> {
  if (options.kind !== '代码标识符') return { excerpts: [] }
  if (options.switches.retrievalFail) return { excerpts: [], degradedReason: '检索失败' }

  const controller = new AbortController()
  const abort = (): void => controller.abort()
  if (options.signal.aborted) controller.abort()
  else options.signal.addEventListener('abort', abort, { once: true })
  const workSignal = controller.signal
  const scoped: WorkspaceReader = { ...reader, signal: workSignal }

  const work = (async (): Promise<RetrievalResult> => {
    const delay = options.switches.retrievalDelayMs
    if (delay !== undefined && delay > 0) await sleep(delay, workSignal)
    const excerpts = await retrieveExcerpts(scoped, options.selection)
    return { excerpts }
  })()

  const timer = new Promise<'timeout'>(resolve => {
    setTimeout(() => resolve('timeout'), options.retrievalTimeoutMs).unref?.()
  })
  const raced = await Promise.race([
    work.then(result => ({ result }), error => ({ error })),
    timer,
  ])
  options.signal.removeEventListener('abort', abort)
  if (raced === 'timeout') {
    controller.abort()
    work.catch(() => {})
    return { excerpts: [], degradedReason: '检索超时' }
  }
  if ('error' in raced) {
    work.catch(() => {})
    return { excerpts: [], degradedReason: '检索失败' }
  }
  return raced.result
}

export interface AssembleInput {
  glossaryHit: { location: string; entry: GlossaryEntry } | null
  retrieval: readonly RetrievalExcerpt[]
  meta: readonly MetaFile[]
  /** 选区所在轮排在最前，其余轮从新到旧。 */
  recentTurns: readonly string[]
  budget: number
}

/** 按优先级组装条目并套用 token 预算。顺序：术语表命中 → 定义上下文 → 项目元文件 → 会话近轮。 */
export function assembleContext(input: AssembleInput): { entries: ContextEntry[]; estimatedTokens: number } {
  const raw: { kind: ContextEntryKind; location: string; text: string }[] = []
  if (input.glossaryHit !== null) {
    const { entry, location } = input.glossaryHit
    const lines = [`项目义：${entry.projectSense}`]
    if (entry.generalSense !== undefined) lines.push(`通用义：${entry.generalSense}`)
    raw.push({ kind: '术语表', location, text: lines.join('\n') })
  }
  for (const excerpt of input.retrieval) {
    raw.push({ kind: '定义上下文', location: excerpt.location, text: excerpt.text })
  }
  for (const file of input.meta) {
    raw.push({ kind: '项目元文件', location: file.location, text: file.text })
  }
  input.recentTurns.forEach((text, index) => {
    raw.push({ kind: '会话近轮', location: index === 0 ? '选区所在轮' : `最近第 ${index} 轮`, text })
  })
  const entries: ContextEntry[] = raw.map((entry, index) => ({ ...entry, id: index + 1 }))
  return applyTokenBudget(entries, input.budget)
}

/** 最低项目锚点：工作区的名字与路径。无工作区时说明这一点。 */
export function lowestAnchor(workspace: Workspace | null): { type: '最低项目锚点'; location: string } {
  if (workspace === null) return { type: '最低项目锚点', location: '未绑定工作区' }
  return { type: '最低项目锚点', location: `${workspace.name}（${workspace.path}）` }
}
