// DST-004、DST-005：三行协议解析与依据核对（纯函数）。
// 对应规格 R-QUERY-013、R-QUERY-014、R-QUERY-015 与 AC-021。
// 工作目录：containers/dsh-projdict（先 pnpm build，再 pnpm test）。

import test from 'node:test'
import assert from 'node:assert/strict'
import { parseAnswer, verifyEvidence, buildPrompt, SENSE_LIMIT } from '../lib/explain.js'

test('DST-004 标准三行与带加粗标记的三行解析出相同结果', () => {
  const standard = parseAnswer('项目义：解析工作目录\n通用义：一个函数\n依据：1,3')
  const bold = parseAnswer('**项目义：** 解析工作目录\n**通用义：** 一个函数\n**依据：** 1,3')
  assert.deepEqual(standard, { projectSense: '解析工作目录', generalSense: '一个函数', evidenceIds: [1, 3] })
  assert.deepEqual(bold, standard)
})

test('DST-004 缺依据行时依据为空数组，前两层不变', () => {
  const parsed = parseAnswer('项目义：解析工作目录\n通用义：一个函数')
  assert.equal(parsed.projectSense, '解析工作目录')
  assert.equal(parsed.generalSense, '一个函数')
  assert.deepEqual(parsed.evidenceIds, [])
})

test('DST-004 容忍列表符号、多余空行与重复编号', () => {
  const parsed = parseAnswer('- 项目义：解析工作目录\n\n- 通用义：一个函数\n依据：2、2、4')
  assert.equal(parsed.projectSense, '解析工作目录')
  assert.deepEqual(parsed.evidenceIds, [2, 4])
})

test('DST-004 解析不出项目义行时整段当项目义、依据为空（R4 兜底）', () => {
  const parsed = parseAnswer('就是一个函数，用来解析工作目录。')
  assert.equal(parsed.projectSense, '就是一个函数，用来解析工作目录。')
  assert.equal(parsed.generalSense, '')
  assert.deepEqual(parsed.evidenceIds, [])
})

test('项目义与通用义截到 120 字', () => {
  const parsed = parseAnswer(`项目义：${'汉'.repeat(200)}\n通用义：${'字'.repeat(150)}\n依据：1`)
  assert.equal(Array.from(parsed.projectSense).length, SENSE_LIMIT)
  assert.equal(Array.from(parsed.generalSense).length, SENSE_LIMIT)
})

const ENTRIES = [
  { id: 1, kind: '定义上下文', location: 'src/sandbox/scope.ts:41', text: 'export function resolveWorkspaceScope' },
  { id: 2, kind: '项目元文件', location: 'README.md', text: '# sandbox-kit' },
  { id: 3, kind: '会话近轮', location: '选区所在轮', text: '看一下 resolveWorkspaceScope' },
]

test('DST-005 引用一个存在的编号与一个不存在的编号，只保留存在的那个', () => {
  const evidence = verifyEvidence([1, 9], ENTRIES)
  assert.equal(evidence.length, 1)
  assert.deepEqual(evidence[0], {
    type: '文件',
    location: 'src/sandbox/scope.ts:41',
    excerpt: 'export function resolveWorkspaceScope',
  })
})

test('DST-005 全部编号都不存在时依据为空，交由编排标「依据不可核对」', () => {
  assert.deepEqual(verifyEvidence([9, 10], ENTRIES), [])
})

test('会话近轮的依据类型是会话片段；片段截到 300 字符；列表最多 5 条', () => {
  const longTurn = [{ id: 1, kind: '会话近轮', location: '选区所在轮', text: '汉'.repeat(500) }]
  const evidence = verifyEvidence([1], longTurn)
  assert.equal(evidence[0].type, '会话片段')
  assert.equal(Array.from(evidence[0].excerpt).length, 300)

  const turns = Array.from({ length: 8 }, (_, index) => ({
    id: index + 1,
    kind: '会话近轮',
    location: `最近第 ${index + 1} 轮`,
    text: '汉'.repeat(500),
  }))
  assert.equal(verifyEvidence(turns.map(entry => entry.id), turns).length, 5)
})

test('提示词带上条目编号与「只引用编号」的要求', () => {
  const { system, prompt } = buildPrompt({
    selection: 'resolveWorkspaceScope',
    kind: '代码标识符',
    insideCodeBlock: false,
    workspace: { name: 'sample-ws', path: 'C:/ws/sample-ws' },
    entries: ENTRIES,
    recentTurns: ['看一下 resolveWorkspaceScope'],
  })
  assert.match(system, /项目义：/)
  assert.match(system, /依据：/)
  assert.match(prompt, /\[1\]/)
  assert.match(prompt, /src\/sandbox\/scope\.ts:41/)
  assert.match(prompt, /sample-ws/)
})
