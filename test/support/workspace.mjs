// 集成测试用的假服务：文件服务、会话、工作目录与模型。
// 工作目录：containers/dsh-projdict（先 pnpm build，再 pnpm test）。
// 这些假对象只实现 lib/ 里用到的形状，不 mock 被测逻辑本身。

import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolveConfig } from '../../lib/config.js'
import { runExplain } from '../../lib/explain.js'

const FIXTURES = fileURLToPath(new URL('../fixtures/', import.meta.url))

/** 把相对路径解析成规范路径：存在的部分取真实路径，不存在的尾部原样拼上（同 ctx.fs.resolve 的行为）。 */
function canonicalize(absolute) {
  const missing = []
  let current = path.resolve(absolute)
  while (!existsSync(current)) {
    missing.unshift(path.basename(current))
    const parent = path.dirname(current)
    if (parent === current) break
    current = parent
  }
  const base = existsSync(current) ? realpathSync(current) : current
  return missing.length === 0 ? base : path.join(base, ...missing)
}

/**
 * 以真实文件为后端的假文件服务。
 * `canonicalOverrides` 可以把某个路径的规范身份映射到别处，用来模拟指向工作区之外的符号链接
 * （不依赖平台是否允许创建符号链接）。
 */
export function createFakeFs(options = {}) {
  const canonicalOverrides = new Map(Object.entries(options.canonicalOverrides ?? {}))
  const calls = { resolve: [], stat: [], readText: [], listDir: [] }
  const canonicalOf = (candidate, cwd) => {
    const key = path.resolve(cwd ?? process.cwd(), candidate)
    const mapped = canonicalOverrides.get(key)
    return mapped ?? canonicalize(key)
  }
  return {
    calls,
    processPath(target) {
      return target.targetKey
    },
    async resolve(candidate, opts = {}) {
      calls.resolve.push(candidate)
      return { targetKey: canonicalOf(candidate, opts.cwd), displayPath: candidate }
    },
    async stat(target) {
      calls.stat.push(target.targetKey)
      try {
        const info = statSync(target.targetKey)
        if (info.isFile()) return { type: 'file', size: info.size }
        if (info.isDirectory()) return { type: 'directory' }
        return { type: 'other' }
      } catch {
        return undefined
      }
    },
    async readText(target, signal) {
      if (signal?.aborted) throw new Error('aborted')
      calls.readText.push(target.targetKey)
      return readFileSync(target.targetKey, 'utf8')
    },
    async listDir(target) {
      calls.listDir.push(target.targetKey)
      return readdirSync(target.targetKey)
        .sort()
        .map((name) => {
          const resolved = path.join(target.targetKey, name)
          let info
          try {
            info = statSync(resolved)
          } catch {
            return { name, type: 'other', target: { targetKey: resolved } }
          }
          const target2 = { targetKey: canonicalOf(resolved) }
          if (info.isDirectory()) return { name, type: 'directory', target: target2 }
          if (info.isFile()) return { name, type: 'file', target: target2, size: info.size }
          return { name, type: 'other', target: target2 }
        })
    },
  }
}

/** 复制一个样例工作区到临时目录，返回它的绝对路径。`extra` 是相对路径到内容的映射。 */
export function copyWorkspace(name, extra = {}) {
  const root = mkdtempSync(path.join(tmpdir(), `projdict-${name}-`))
  copyDirectory(path.join(FIXTURES, 'workspaces', name), root)
  for (const [relative, content] of Object.entries(extra)) {
    const file = path.join(root, ...relative.split('/'))
    mkdirSync(path.dirname(file), { recursive: true })
    writeFileSync(file, content, 'utf8')
  }
  return root
}

function copyDirectory(from, to) {
  mkdirSync(to, { recursive: true })
  for (const entry of readdirSync(from, { withFileTypes: true })) {
    const source = path.join(from, entry.name)
    const destination = path.join(to, entry.name)
    if (entry.isDirectory()) copyDirectory(source, destination)
    else if (entry.isFile()) {
      mkdirSync(path.dirname(destination), { recursive: true })
      copyFileSync(source, destination)
    }
  }
}

/** 读术语表 fixture。 */
export function glossary(name) {
  return readFileSync(path.join(FIXTURES, 'glossary', `${name}.md`), 'utf8')
}

/** 造会话消息：一条真人提问加一条助手回复算一轮。没有文字的轮次由 null 表示。 */
export function messagesFromTurns(turnTexts, cwd) {
  const messages = []
  for (const text of turnTexts) {
    if (text === null) {
      messages.push({ role: 'user', source: { kind: 'user' }, content: [] })
      continue
    }
    messages.push({ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] })
    messages.push({ role: 'assistant', content: [{ type: 'text', text: `回复：${text}` }] })
  }
  return { header: { cwd }, deriveMessages: () => messages }
}

/**
 * 假模型：返回固定三行答案；`hang` 时一直不返回，直到中止信号触发。
 * `chunks` 传字符串数组时逐段吐出（模拟真实流式），不传时整段一次吐出。
 */
export function createStubLlm(answer, options = {}) {
  const calls = []
  return {
    calls,
    stream(optionsIn) {
      calls.push(optionsIn)
      return (async function* generate() {
        if (options.hang === true) {
          await new Promise((resolve) => {
            if (optionsIn.signal?.aborted === true) resolve()
            else optionsIn.signal?.addEventListener('abort', () => resolve(), { once: true })
          })
          return
        }
        yield { type: 'block-start', index: 0, blockType: 'text' }
        const deltas = options.chunks ?? [answer]
        for (const text of deltas) {
          yield { type: 'text-delta', index: 0, text }
        }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: answer } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      })()
    },
  }
}

/** 造一次 runExplain 需要的依赖，并把发出的事件收集起来。 */
export function createDeps(overrides = {}) {
  const events = []
  const defaultSwitches = {
    retrievalDelayMs: undefined,
    retrievalFail: false,
    modelFail: false,
    modelStall: false,
    modelStubPath: undefined,
    echoContext: false,
    noWorkspace: false,
  }
  const { switches, config, ...rest } = overrides
  const deps = {
    sessions: { get: () => undefined },
    workingDirectory: { get: () => '' },
    fs: undefined,
    llm: createStubLlm('项目义：占位\n通用义：占位\n依据：1'),
    defaultModel: { currentSelection: () => ({ provider: 'fake', model: 'fake-model' }) },
    ...rest,
    config: resolveConfig(config),
    switches: { ...defaultSwitches, ...(switches ?? {}) },
  }
  return { deps, events }
}

/** 跑一次解释，返回事件列表与耗时。 */
export async function runOnce(deps, events, request, options = {}) {
  const started = Date.now()
  await runExplain(
    { request, signal: options.signal ?? new AbortController().signal, emit: event => events.push(event) },
    deps,
  )
  return { elapsed: Date.now() - started }
}

/** 常用请求体。 */
export function request(text, overrides = {}) {
  return {
    sessionId: 'session-1',
    text,
    insideCodeBlock: false,
    messageText: overrides.messageText ?? `看一下 ${text}`,
    ...overrides,
  }
}

/** 从事件里取 done 的结果。 */
export function resultOf(events) {
  const done = events.find(event => event.type === 'done')
  return done?.result
}
